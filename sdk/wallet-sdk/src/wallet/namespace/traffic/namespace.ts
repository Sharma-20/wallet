// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { LedgerCommonSchemas } from '@canton-network/core-ledger-client-types'
import type { Ops } from '@canton-network/core-provider-ledger'
import {
    HOLDING_INTERFACE_ID,
    type HoldingView,
    type InstrumentId,
    type Transfer,
} from '@canton-network/core-token-standard'
import { TokenStandardService } from '@canton-network/core-token-standard-service'
import {
    ConversionRate,
    TrafficPurchaseApiError,
    TrafficPurchaseClient,
    TrafficPurchaser,
    type ConversionRateWithDisclosures,
    type TrafficPurchaser_PurchaseCredits,
    type TrafficPurchaserWithDisclosures,
} from '@canton-network/core-traffic-purchase'
import { ACSReader } from '@canton-network/core-acs-reader'
import type { PrettyContract } from '@canton-network/core-tx-parser'
import type { Numeric, PartyId } from '@canton-network/core-types'
import type { AccessTokenProvider } from '@canton-network/core-wallet-auth'
import { Decimal } from 'decimal.js'
import { z } from 'zod'

import type { SDKContext } from '../../init/types/context.ts'
import type { SDKLogger } from '../../logger/logger.ts'
import { findAsset } from '../asset/index.ts'
import type { PreparedCommand } from '../transactions/types.ts'
import { dedupeDisclosedContracts } from '../utils/disclosedContracts.ts'
import { ParsedURL, parseAssets, type URLInput } from '../utils/url.ts'
import {
    assetNeededFor,
    parseAndNormalizeDamlDecimal,
    sumAmounts,
    wholeBytes,
} from './pricing.ts'
import { assertSetupParams, planTrafficSetup, trafficSetupOf } from './setup.ts'
import type {
    ActiveTrafficSetup,
    ContractIdString,
    DiscloseTrafficSetupParams,
    PurchaseTrafficParams,
    SetupTrafficParams,
    TopUpTrafficParams,
    TrafficAccount,
    TrafficSetupPlan,
} from './types.ts'

/** Allowed delay of execute after prepare operation */
const DEFAULT_EXECUTE_BEFORE_MS = 10 * 60 * 1000

/**
 * Sets the registry request's requestedAt to 60 seconds before now,
 * allowing for clock differences with the participant.
 *
 * The ledger transfer uses ledger time, so this offset only affects the registry request
 */
const REQUESTED_AT_SKEW_MS = 60_000

/**
 * The registry's choice context, as the choice expects it.
 *
 */
type TransferExtraArgs = TrafficPurchaser_PurchaseCredits['transferExtraArgs']

type HoldingCids = TrafficPurchaser_PurchaseCredits['holdingCids']

type ConversionRateCid = TrafficPurchaser_PurchaseCredits['conversionRateCid']

type TransferFactoryCid = TrafficPurchaser_PurchaseCredits['transferFactoryCid']

/**
 * What `purchaseTraffic` needs on top of the base context: a registry to ask how
 * a payment would settle, and a way to read the buyer's holdings.
 *
 */
export type TrafficPurchaseContext = SDKContext & {
    tokenStandardService: TokenStandardService
    registryUrls: URLInput[]
    /**
     * What authenticates against a paymaster's off-ledger API.
     *
     * Kept apart from the token registries' provider because a paymaster URL is
     * a *per-call* parameter: reusing the configured bearer token would send it
     * to whatever host a caller happens to name. Defaults to sending none.
     */
    paymasterAuth: AccessTokenProvider
}

/**
 * The paymaster's half of a purchase, however it was arrived at.
 *
 * What `purchaseTraffic` works with once a caller's params and a paymaster's
 * answers have been reconciled, so nothing downstream has to know which of the
 * two a figure came from.
 */
type PaymasterTerms = {
    trafficPurchaserCid: ContractIdString
    conversionRateCid: ContractIdString
    paymasterReceiver: PartyId
    /** The rate to price at. Present exactly when a `trafficAmount` needs pricing. */
    conversionRate?: Numeric
    disclosedContracts: LedgerCommonSchemas['DisclosedContract'][]
}

/** What the paymaster answered. `null` when no paymaster was asked. */
type ServedTerms = {
    purchaser: TrafficPurchaserWithDisclosures | null
    rate: ConversionRateWithDisclosures | null
}

/**
 * Traffic accounting on a Canton participant, and buying traffic on-ledger.
 *
 * The `/v2/traffic/*` endpoints behind `getTraffic`/`topUpTraffic` are only
 * served when the participant runs with `traffic-enforcement.enabled = true`;
 * otherwise, they receive 404.
 */
export class TrafficAccountNamespace {
    private readonly logger: SDKLogger
    private readonly acsReader: ACSReader

    constructor(private readonly ctx: TrafficPurchaseContext) {
        this.logger = ctx.logger.child({ namespace: 'TrafficAccountNamespace' })
        this.acsReader = new ACSReader(ctx.ledgerProvider)
    }

    /**
     * Current traffic balance of an account.
     *
     * Needs `ActAs` or `ExecuteAs` rights on the party the account id names.
     */
    public async getTraffic(accountId: string): Promise<TrafficAccount> {
        this.logger.debug({ accountId }, 'Fetching traffic account')

        return this.ctx.ledgerProvider.request<Ops.GetV2TrafficAccountsAccountId>(
            {
                method: 'ledgerApi',
                params: {
                    resource: '/v2/traffic/accounts/{account-id}',
                    requestMethod: 'get',
                    path: { 'account-id': accountId },
                },
            }
        )
    }

    /**
     * Applies a balance delta to an account, and reports the state it came to.
     *
     * Admin-only, and off-ledger: this moves the participant's own accounting,
     * so nothing about it is recorded on the ledger.
     */
    public async topUpTraffic(
        params: TopUpTrafficParams
    ): Promise<TrafficAccount> {
        const { accountId, balanceDelta } = params
        const deduplicationId = params.deduplicationId ?? crypto.randomUUID()

        this.logger.debug(
            { accountId, balanceDelta, deduplicationId },
            'Topping up traffic account'
        )

        const updated =
            await this.ctx.ledgerProvider.request<Ops.PostV2TrafficAccounts>({
                method: 'ledgerApi',
                params: {
                    resource: '/v2/traffic/accounts',
                    requestMethod: 'post',
                    body: { accountId, balanceDelta, deduplicationId },
                },
            })

        return updated.response
    }

    /**
     * Builds the `TrafficPurchaser_PurchaseCredits` command that buys traffic
     * from a paymaster with token-standard holdings. Does not submit it.
     *
     * Paymaster terms missing from `params` are read from `paymasterApiUrl`.
     * A term given in `params` takes precedence.
     *
     * @returns The command and the contracts to disclose with it.
     * @throws {SDKError} `BadRequest` for invalid `params` or a missing
     * paymaster term. `NotFound` if the purchaser has no spendable holdings or
     * the paymaster does not sell traffic for the instrument. `Unauthenticated`,
     * `Unauthorized` or `Unexpected` if the paymaster API fails.
     */
    public async purchaseTraffic(
        params: PurchaseTrafficParams
    ): Promise<PreparedCommand<'ExerciseCommand'>> {
        const executeBefore =
            params.executeBefore ??
            new Date(Date.now() + DEFAULT_EXECUTE_BEFORE_MS)

        const paymasterApi =
            params.paymasterApiUrl === undefined
                ? null
                : new TrafficPurchaseClient(
                      new ParsedURL(this.ctx, params.paymasterApiUrl).href,
                      this.ctx.paymasterAuth
                  )

        const [asset, servedPurchaser] = await Promise.all([
            this.resolveAsset(params.instrumentId, params.registryUrl),
            paymasterApi === null
                ? null
                : this.withPaymasterErrorHandling({
                      read: () => paymasterApi.getTrafficPurchaser(),
                      notFoundMessage: `The paymaster at ${paymasterApi.url} is not set up to sell traffic: it has no TrafficPurchaser.`,
                  }),
        ])
        const instrumentId: InstrumentId = {
            admin: asset.admin,
            id: asset.id,
        }

        // Only now, and not alongside the above: a rate is keyed by the
        // instrument's `{ admin, id }` pair, and the admin is whatever the
        // token registry just said it is. Guessing it to save a round trip
        // would be guessing which instrument is being paid with.
        const servedRate =
            paymasterApi === null
                ? null
                : await this.withPaymasterErrorHandling({
                      read: () => paymasterApi.getConversionRate(instrumentId),
                      notFoundMessage: `The paymaster at ${paymasterApi.url} does not sell traffic for ${instrumentId.id} administered by ${instrumentId.admin}.`,
                  })

        const terms = this.resolvePaymasterTerms({
            params,
            instrumentId,
            served: { purchaser: servedPurchaser, rate: servedRate },
        })

        const { holdingCids, assetAmount } = await this.priceThePurchase({
            params,
            terms,
            instrumentId,
        })

        this.logger.debug(
            {
                purchaser: params.purchaser,
                targetAccount: params.targetAccount,
                assetAmount,
                trafficAmount: params.trafficAmount,
                holdings: holdingCids.length,
            },
            'Pricing a traffic purchase'
        )

        const factory = await this.resolveTransferFactory({
            params,
            terms,
            instrumentId,
            registryUrl: new ParsedURL(this.ctx, asset.registryUrl),
            holdingCids,
            assetAmount,
            executeBefore,
        })

        const choiceArgument: TrafficPurchaser_PurchaseCredits = {
            purchaser: params.purchaser,
            // A plain account id: the model takes `Text` and re-validates it
            // (at most 255 characters, non-empty `/`-separated segments).
            targetAccount: params.targetAccount,
            // Read off the resolved terms so a paymaster-served rate is used
            // when the caller did not pin one. The generated contract-id type
            // is branded; the value is the plain string the ledger reported.
            conversionRateCid: terms.conversionRateCid as ConversionRateCid,
            holdingCids,
            transferFactoryCid: factory.factoryId,
            // A Daml `Optional` is the value itself, or null for `None`;
            // `None` is what tells the choice to spend the holdings in full.
            requestedTrafficAmount: params.trafficAmount ?? null,
            executeBefore: executeBefore.toISOString(),
            transferExtraArgs: {
                context: { values: factory.contextValues },
                meta: { values: {} },
            },
        }

        return [
            {
                ExerciseCommand: {
                    templateId: TrafficPurchaser.templateId,
                    contractId: terms.trafficPurchaserCid,
                    choice: TrafficPurchaser.TrafficPurchaser_PurchaseCredits
                        .choiceName,
                    choiceArgument,
                },
            },
            // The paymaster's set and the registry's choice context overlap in
            // practice -- both can name the same instrument configuration --
            // and the participant rejects a contract disclosed twice.
            dedupeDisclosedContracts([
                ...terms.disclosedContracts,
                ...factory.disclosedContracts,
            ]),
        ]
    }

    /**
     * Works out what a paymaster's ledger needs in order to sell traffic, and
     * returns the commands that get it there.
     *
     * Idempotent by design. The ledger is meant to carry one `TrafficPurchaser`
     * per paymaster and one `ConversionRate` per instrument that paymaster
     * accepts, so this reads what is already there and plans only the
     * difference: what is missing is created, a rate whose terms have changed is
     * repriced through `ConversionRate_Update`, and one that already matches is
     * left alone. Calling it twice with the same params plans nothing at all;
     * the result says which of the three applies to each rate, since repricing
     * replaces a contract and invalidates any disclosure a buyer cached for it.
     *
     * Convergence is scoped to what the call names. Each `ConversionRateSpec` is
     * the whole intended terms of its rate rather than a patch -- a field left
     * out is set to `None` -- while an instrument no spec mentions is not
     * touched at all, so a partial call cannot withdraw an instrument from sale.
     *
     * Nothing is submitted here: the paymaster signs for itself, so the caller
     * drives `sdk.ledger.internal.submit({ commands, actAs: [paymaster] })` for
     * a participant-hosted paymaster, or
     * `sdk.ledger.prepare({ partyId: paymaster, commands })` for an external
     * one. Everything planned goes on in a single transaction, so a setup takes
     * effect whole or not at all.
     *
     * The model's DAR must already be vetted on the participant, and the
     * paymaster party must already exist -- deploying a package and allocating
     * a party are an operator's steps (`sdk.ledger.dar.upload`,
     * `sdk.party.internal.allocate`), not this method's.
     *
     * What it cannot do is serialise itself against another setup running at the
     * same moment. A paymaster that ends up with two purchasers, or an
     * instrument with two live rates, is reported with both contract ids named
     * rather than resolved by guessing -- see the note in `setup.ts`.
     */
    public async setup(params: SetupTrafficParams): Promise<TrafficSetupPlan> {
        const { paymaster } = params
        // Refused before the read, so a call that could never converge does not
        // spend a round trip on an ACS it is not going to use.
        this.withErrorHandling(() => assertSetupParams(params))

        const contracts = await this.readActiveSetup(paymaster)

        const existing = this.withErrorHandling(() =>
            trafficSetupOf(paymaster, contracts)
        )
        const plan = this.withErrorHandling(() =>
            planTrafficSetup(existing, params)
        )

        // Only the contracts the plan leaves alone can be disclosed: a created
        // or repriced one has no contract id until the caller's transaction
        // commits, and `disclose` is what resolves those afterwards.
        const reused = new Set(
            [
                plan.trafficPurchaser.contractId,
                ...plan.conversionRates.map((rate) => rate.contractId),
            ].filter((contractId) => contractId !== undefined)
        )
        const disclosedContracts = dedupeDisclosedContracts(
            contracts
                .filter((contract) => reused.has(contract.contractId))
                .map((contract) => this.toDisclosedContract(contract))
        )

        this.logger.debug(
            {
                paymaster,
                commands: plan.commands.length,
                trafficPurchaser: plan.trafficPurchaser.status,
                conversionRates: plan.conversionRates.map((rate) => ({
                    instrumentId: rate.instrumentId,
                    status: rate.status,
                })),
            },
            'Planned a traffic setup'
        )

        return { ...plan, disclosedContracts }
    }

    /**
     * Everything of a paymaster's traffic setup that is live on the ledger.
     *
     * One ACS read filtered to the two templates. Useful on its own to diagnose
     * what `setup` refuses: a paymaster carrying two `TrafficPurchaser`s, or an
     * instrument priced by two live `ConversionRate`s.
     *
     * Needs no rights beyond the ones a setup already needs in order to submit,
     * since acting as a party implies reading as it.
     */
    public async readTrafficSetup(
        paymaster: PartyId
    ): Promise<ActiveTrafficSetup> {
        const contracts = await this.readActiveSetup(paymaster)
        return this.withErrorHandling(() =>
            trafficSetupOf(paymaster, contracts)
        )
    }

    /**
     * The paymaster's half of a purchase: the contracts a buyer has to disclose.
     *
     * A buyer is a stakeholder on neither the `TrafficPurchaser` nor the
     * `ConversionRate` -- both are signed by the paymaster alone -- so a
     * submission that names them has to carry them. Only a party that can read
     * them can produce the blobs, which makes this the paymaster's call and not
     * the buyer's; how the result reaches the buyer is between the two of them.
     *
     * `setup` already returns these for the contracts it leaves alone. This is
     * what resolves the rest, once the commands it planned have been submitted
     * and their contract ids are known.
     * TODO jarekr - do we need it?
     */
    public async disclose(
        params: DiscloseTrafficSetupParams
    ): Promise<LedgerCommonSchemas['DisclosedContract'][]> {
        const disclosed = await Promise.all(
            params.contractIds.map((contractId) =>
                this.discloseOne(contractId, params.asParty)
            )
        )
        return dedupeDisclosedContracts(disclosed)
    }

    /** Reads one contract as `asParty`, with the blob a disclosure needs. */
    private async discloseOne(
        contractId: ContractIdString,
        asParty: PartyId
    ): Promise<LedgerCommonSchemas['DisclosedContract']> {
        const events =
            await this.ctx.ledgerProvider.request<Ops.PostV2EventsEventsByContractId>(
                {
                    method: 'ledgerApi',
                    params: {
                        resource: '/v2/events/events-by-contract-id',
                        requestMethod: 'post',
                        body: {
                            contractId,
                            eventFormat: {
                                filtersByParty: {
                                    // The blob is only computed when the filter
                                    // asks for it, and a wildcard filter is the
                                    // way to ask for it whatever the template.
                                    [asParty]: {
                                        cumulative: [
                                            {
                                                identifierFilter: {
                                                    WildcardFilter: {
                                                        value: {
                                                            includeCreatedEventBlob: true,
                                                        },
                                                    },
                                                },
                                            },
                                        ],
                                    },
                                },
                                verbose: false,
                            },
                        },
                    },
                }
            )

        const created = events.created?.createdEvent
        if (created === undefined) {
            this.ctx.error.throw({
                message:
                    `Contract ${contractId} has no create event ${asParty} can read, so it ` +
                    'cannot be disclosed.',
                type: 'NotFound',
            })
        }

        return this.toDisclosedContract({
            ...created,
            synchronizerId: events.created?.synchronizerId,
        })
    }

    /**
     * Reads the paymaster's `TrafficPurchaser` and `ConversionRate` contracts.
     *
     * Straight to the service rather than through the ACS cache: converging on
     * what the ledger says now is the whole point, and a cached answer could
     * plan a create for a contract that is already there.
     *
     * The filter this builds already asks for `includeCreatedEventBlob`, so one
     * read yields both the arguments to converge on and the blobs a buyer's
     * disclosures need. Filtering to the paymaster is enough to say the
     * contracts are its own: it is the sole signatory of both templates.
     */
    private async readActiveSetup(paymaster: PartyId) {
        return this.acsReader.raw.readJsContracts({
            parties: [paymaster],
            templateIds: [
                TrafficPurchaser.templateId,
                ConversionRate.templateId,
            ],
            filterByParty: true,
        })
    }

    /** One active contract as a disclosure, refusing one with no blob. */
    private toDisclosedContract(contract: {
        templateId: string
        contractId: string
        createdEventBlob?: string | undefined
        synchronizerId?: string | undefined
    }): LedgerCommonSchemas['DisclosedContract'] {
        if (
            contract.createdEventBlob === undefined ||
            contract.createdEventBlob === ''
        ) {
            this.ctx.error.throw({
                message:
                    `Contract ${contract.contractId} came back without a created event blob, ` +
                    'so it cannot be disclosed. The reading party has to be a stakeholder on ' +
                    'it, and the filter has to ask for the blob.',
                type: 'BadRequest',
            })
        }

        return {
            templateId: contract.templateId,
            contractId: contract.contractId,
            createdEventBlob: contract.createdEventBlob,
            ...(contract.synchronizerId === undefined
                ? {}
                : { synchronizerId: contract.synchronizerId }),
        }
    }

    /**
     * Runs a pure calculation, reporting the plain `Error` it rejects with as an
     * `SDKError`.
     *
     * `pricing.ts` and `setup.ts` are pure by design -- they hold no SDK context
     * -- so a `Decimal` that cannot be parsed, a non-positive rate, or a ledger
     * a setup refuses to converge all arrive as plain `Error`s. Every other
     * failure this namespace produces goes through `ctx.error.throw`, so the
     * translation belongs here rather than leaving a caller to handle two kinds
     * of error from one method.
     */
    private withErrorHandling<T>(compute: () => T): T {
        try {
            return compute()
        } catch (originalError) {
            return this.ctx.error.throw({
                message:
                    originalError instanceof Error
                        ? originalError.message
                        : String(originalError),
                type: 'BadRequest',
                originalError,
            })
        }
    }

    /** Resolve the instrument's AssetBody. */
    private async resolveAsset(
        instrumentId: string,
        registryUrl: PurchaseTrafficParams['registryUrl']
    ) {
        const assets = parseAssets(
            this.ctx,
            await this.ctx.tokenStandardService.registriesToAssets(
                this.ctx.registryUrls.map(
                    (input) => new ParsedURL(this.ctx, input)
                )
            )
        )

        return findAsset(
            assets,
            instrumentId,
            this.ctx.error,
            new ParsedURL(this.ctx, registryUrl)
        )
    }

    /**
     * Runs a read against a paymaster and reports any failure as an `SDKError`.
     *
     * The HTTP status determines the error type. A failure without a status,
     * such as an unreachable host, is reported as `Unexpected`.
     *
     * @returns The result of the read.
     * @throws {SDKError} `NotFound` for a 404, `Unauthenticated` for a 401,
     * `Unauthorized` for a 403, and `Unexpected` for anything else.
     */
    private async withPaymasterErrorHandling<T>(options: {
        read: () => Promise<T>
        notFoundMessage: string
    }): Promise<T> {
        const { read, notFoundMessage } = options
        try {
            return await read()
        } catch (originalError) {
            const status =
                originalError instanceof TrafficPurchaseApiError
                    ? originalError.status
                    : null

            if (status === 404) {
                return this.ctx.error.throw({
                    message: notFoundMessage,
                    type: 'NotFound',
                    originalError,
                })
            }

            return this.ctx.error.throw({
                message:
                    originalError instanceof Error
                        ? originalError.message
                        : String(originalError),
                type:
                    status === 401
                        ? 'Unauthenticated'
                        : status === 403
                          ? 'Unauthorized'
                          : 'Unexpected',
                originalError,
            })
        }
    }

    /**
     * Merges the paymaster terms given in `params` with the terms the paymaster
     * served. A term given in `params` takes precedence.
     *
     * @returns The contract ids, receiver and disclosures to buy with, and the
     * conversion rate when `params.trafficAmount` is given.
     * @throws {SDKError} `Unexpected` if the served rate is for another
     * instrument. `BadRequest` if a term or the conversion rate has no value
     * from either source.
     */
    private resolvePaymasterTerms(options: {
        params: PurchaseTrafficParams
        instrumentId: InstrumentId
        served: ServedTerms
    }): PaymasterTerms {
        const { params, instrumentId, served } = options
        if (
            served.rate !== null &&
            (served.rate.instrumentId.admin !== instrumentId.admin ||
                served.rate.instrumentId.id !== instrumentId.id)
        ) {
            // Pricing at another instrument's rate would overpay.
            this.ctx.error.throw({
                message: `The paymaster at ${String(params.paymasterApiUrl)} served a rate for ${served.rate.instrumentId.id} (admin ${served.rate.instrumentId.admin}), not for ${instrumentId.id} (admin ${instrumentId.admin}).`,
                type: 'Unexpected',
            })
        }

        const trafficPurchaserCid =
            params.trafficPurchaserCid ?? served.purchaser?.trafficPurchaserId
        const conversionRateCid =
            params.conversionRateCid ?? served.rate?.conversionRateId
        const paymasterReceiver =
            params.paymasterReceiver ?? served.purchaser?.paymasterReceiver

        this.assertTerm(trafficPurchaserCid, 'trafficPurchaserCid')
        this.assertTerm(conversionRateCid, 'conversionRateCid')
        this.assertTerm(paymasterReceiver, 'paymasterReceiver')

        this.warnOnStaleTerms({ params, servedRate: served.rate })

        return {
            trafficPurchaserCid,
            conversionRateCid,
            paymasterReceiver,
            // Only priced when a traffic amount has to be converted into a
            // cost. Spending holdings in full never consults a rate, so a
            // paymaster serving an unparseable one does not fail that call.
            ...(params.trafficAmount === undefined
                ? {}
                : {
                      conversionRate: this.resolveConversionRate({
                          params,
                          conversionRateCid,
                          servedRate: served.rate,
                      }),
                  }),
            // The caller's go last, because `dedupeDisclosedContracts` keeps
            // the last entry for a contract id -- so an explicitly passed blob
            // beats the served one, as every other stated value does.
            disclosedContracts: dedupeDisclosedContracts([
                ...(served.purchaser?.disclosedContracts ?? []),
                ...(served.rate?.disclosedContracts ?? []),
                ...(params.disclosedContracts ?? []),
            ]),
        }
    }

    /**
     * The conversion rate to price `params.trafficAmount` at:
     * `params.conversionRate`, else the served rate.
     *
     * @throws {SDKError} `BadRequest` if neither is available, if the served
     * rate belongs to a different contract than `conversionRateCid`, or if the
     * served rate is not a valid decimal.
     */
    private resolveConversionRate(options: {
        params: PurchaseTrafficParams
        conversionRateCid: ContractIdString
        servedRate: ConversionRateWithDisclosures | null
    }): Numeric {
        const { params, conversionRateCid, servedRate } = options
        if (params.conversionRate !== undefined) return params.conversionRate

        if (servedRate === null) {
            return this.ctx.error.throw({
                message:
                    'conversionRate is required with trafficAmount. Pass it, or pass paymasterApiUrl to read the rate from the paymaster.',
                type: 'BadRequest',
            })
        }
        if (servedRate.conversionRateId !== conversionRateCid) {
            return this.ctx.error.throw({
                message: `conversionRateCid is ${conversionRateCid}, but the paymaster serves the rate of ${servedRate.conversionRateId}. Pass conversionRate for your contract, or omit conversionRateCid to use the paymaster's.`,
                type: 'BadRequest',
            })
        }
        // Parsed rather than trusted: this figure goes straight into
        // `assetNeededFor`, and `'1e6'` would otherwise become a real transfer
        // request for an amount nobody asked for.
        return this.withErrorHandling(() =>
            parseAndNormalizeDamlDecimal(
                servedRate.conversionRate,
                'the conversion rate'
            )
        )
    }

    /** Reports a term that neither the caller nor the paymaster supplied. */
    private assertTerm(
        value: string | undefined,
        field: string
    ): asserts value is string {
        if (value === undefined) {
            this.ctx.error.throw({
                message: `${field} is required, and neither the call nor the paymaster supplied it. Pass it, or use a paymasterApiUrl that serves it.`,
                type: 'BadRequest',
            })
        }
    }

    /**
     * Warns when the served rate has expired or `params.trafficAmount` exceeds
     * its `maxTrafficPerPurchase`.
     */
    private warnOnStaleTerms(options: {
        params: PurchaseTrafficParams
        servedRate: ConversionRateWithDisclosures | null
    }): void {
        const { params, servedRate } = options
        if (servedRate === null) return

        if (
            servedRate.expiresAt !== undefined &&
            Date.parse(servedRate.expiresAt) <= Date.now()
        ) {
            this.logger.warn(
                {
                    conversionRateCid: servedRate.conversionRateId,
                    expiresAt: servedRate.expiresAt,
                },
                'The paymaster served an expired conversion rate; the ledger will reject the purchase'
            )
        }

        if (
            params.trafficAmount !== undefined &&
            servedRate.maxTrafficPerPurchase !== undefined &&
            Number(params.trafficAmount) >
                Number(servedRate.maxTrafficPerPurchase)
        ) {
            this.logger.warn(
                {
                    trafficAmount: params.trafficAmount,
                    maxTrafficPerPurchase: servedRate.maxTrafficPerPurchase,
                },
                "The requested traffic exceeds the rate's maxTrafficPerPurchase; the ledger will reject the purchase"
            )
        }
    }

    /**
     * Selects the holdings to spend and computes the amount they pay.
     *
     * With `params.trafficAmount`: the cost at the conversion rate, and holdings
     * that cover it. Without it: the holdings in `params.inputUtxos`, or all of
     * the purchaser's unlocked holdings of the instrument, spent in full.
     *
     * @throws {SDKError} `BadRequest` if `trafficAmount` is not a whole number.
     * `NotFound` if there are no spendable holdings.
     */
    private async priceThePurchase(options: {
        params: PurchaseTrafficParams
        terms: PaymasterTerms
        instrumentId: InstrumentId
    }): Promise<{ holdingCids: HoldingCids; assetAmount: Numeric }> {
        const { params, terms, instrumentId } = options
        if (params.trafficAmount !== undefined) {
            const { trafficAmount } = params
            // The rate comes from the resolved terms, because with
            // `paymasterApiUrl` it may be the paymaster's. `resolvePaymasterTerms`
            // sets it whenever `trafficAmount` is given.
            const { conversionRate } = terms
            this.assertTerm(conversionRate, 'conversionRate')

            if (
                this.withErrorHandling(() => wholeBytes(trafficAmount)) !==
                trafficAmount
            ) {
                this.ctx.error.throw({
                    message:
                        `${trafficAmount} is not a whole number of bytes. Traffic is ` +
                        'counted in whole bytes, and the model rejects a fractional request.',
                    type: 'BadRequest',
                })
            }

            const assetAmount = this.withErrorHandling(() =>
                assetNeededFor(trafficAmount, conversionRate)
            )
            // With `inputUtxos` named this returns them as given -- unfiltered
            // and unchecked against the cost, the way `token.transfer.create`
            // also behaves. The model re-validates ownership, instrument and
            // sufficiency, so `prepare` is what rejects a bad selection.
            const holdingCids =
                (await this.ctx.tokenStandardService.core.getInputHoldingsCids({
                    sender: params.purchaser,
                    instrumentAdmin: instrumentId.admin,
                    instrumentId: instrumentId.id,
                    inputUtxos: params.inputUtxos ?? [],
                    amount: new Decimal(assetAmount),
                })) as HoldingCids
            return { holdingCids, assetAmount }
        }

        const spendable = await this.spendableHoldings(params, instrumentId)
        if (spendable.length === 0) {
            this.ctx.error.throw({
                message: params.inputUtxos?.length
                    ? `None of the holdings named in inputUtxos are spendable ${instrumentId.id} ` +
                      `holdings owned by ${params.purchaser}.`
                    : `${params.purchaser} owns no spendable ${instrumentId.id} holdings to ` +
                      'pay with.',
                type: 'NotFound',
            })
        }

        return {
            holdingCids: spendable.map(
                (holding) => holding.contractId
            ) as HoldingCids,
            assetAmount: this.withErrorHandling(() =>
                sumAmounts(
                    spendable.map(
                        (holding) => holding.interfaceViewValue.amount
                    )
                )
            ),
        }
    }

    /**
     * The purchaser's unlocked holdings of one instrument, narrowed to the ones
     * the caller named.
     *
     * Locked holdings are ignored. `ConversionRate_ValidateAssets` accepts a
     * lock that has expired, but only the ledger knows the time that is judged
     * against, so offering one risks a rejection for a holding that was never
     * needed.
     */
    private async spendableHoldings(
        params: PurchaseTrafficParams,
        instrumentId: InstrumentId
    ): Promise<PrettyContract<HoldingView>[]> {
        const now = new Date()
        const holdings =
            await this.ctx.tokenStandardService.listContractsByInterface<HoldingView>(
                HOLDING_INTERFACE_ID,
                params.purchaser
            )

        // `CoreService` is internal to core-token-standard-service, so this
        // duplicates its instrument filter rather than using the package.
        const unlockedHoldings = holdings.filter(
            (holding) =>
                !TokenStandardService.isHoldingLocked(holding, now) &&
                holding.interfaceViewValue.instrumentId.id ===
                    instrumentId.id &&
                holding.interfaceViewValue.instrumentId.admin ===
                    instrumentId.admin
        )

        const requested = params.inputUtxos
        if (requested === undefined || requested.length === 0) {
            return unlockedHoldings
        }
        return unlockedHoldings.filter((holding) =>
            requested.includes(holding.contractId)
        )
    }

    /**
     * The registry checks the same transfer that `TrafficPurchaser_PurchaseCredits`
     * will use, so it prices the right context. We build the choice arguments here
     * because the token-standard builder adds a memo that `emptyMetadata` doesn't include.
     */
    private async resolveTransferFactory(options: {
        params: PurchaseTrafficParams
        terms: PaymasterTerms
        instrumentId: InstrumentId
        registryUrl: ParsedURL
        holdingCids: Transfer['inputHoldingCids']
        assetAmount: Numeric
        executeBefore: Date
    }): Promise<{
        factoryId: TransferFactoryCid
        contextValues: TransferExtraArgs['context']['values']
        disclosedContracts: LedgerCommonSchemas['DisclosedContract'][]
    }> {
        const {
            params,
            terms,
            instrumentId,
            registryUrl,
            holdingCids,
            assetAmount,
            executeBefore,
        } = options
        const transfer: Transfer = {
            sender: params.purchaser,
            receiver: terms.paymasterReceiver,
            amount: assetAmount,
            instrumentId,
            requestedAt: new Date(
                Date.now() - REQUESTED_AT_SKEW_MS
            ).toISOString(),
            executeBefore: executeBefore.toISOString(),
            inputHoldingCids: holdingCids,
            meta: { values: {} },
        }

        const { factoryId, transferKind, choiceContext } =
            await this.ctx.tokenStandardService.transfer.fetchTransferFactoryChoiceContext(
                registryUrl,
                {
                    expectedAdmin: instrumentId.admin,
                    transfer,
                    extraArgs: {
                        context: { values: {} },
                        meta: { values: {} },
                    },
                }
            )

        if (transferKind === 'offer') {
            this.ctx.error.throw({
                message: `The registry at ${registryUrl} would settle this payment as an offer rather than a transfer, so it would not be paid in one step and the purchase would be rejected. The receiver ${terms.paymasterReceiver} needs to pre-approve direct transfers of ${instrumentId.id}.`,
                type: 'BadRequest',
            })
        }

        return {
            factoryId: factoryId as TransferFactoryCid,
            contextValues: contextValuesOf(choiceContext.choiceContextData),
            disclosedContracts: choiceContext.disclosedContracts,
        }
    }
}

const choiceContextSchema = z.object({
    values: z.record(
        z.string(),
        z.custom<TransferExtraArgs['context']['values'][string]>()
    ),
})

function contextValuesOf(
    choiceContextData: unknown
): TransferExtraArgs['context']['values'] {
    const parsed = choiceContextSchema.safeParse(choiceContextData)
    return parsed.success ? parsed.data.values : {}
}
