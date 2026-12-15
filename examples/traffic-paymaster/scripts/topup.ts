// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Credits a traffic account directly, without a purchase.
 *
 * Usage: pnpm topup -- <partyId> [bytes]
 */
import { createAdminSdk, BYTES_PER_AMULET } from './lib.ts'

async function main() {
    // pnpm forwards a literal `--` to the script.
    const argv = process.argv.slice(2)
    const [partyId, bytesArg] = argv[0] === '--' ? argv.slice(1) : argv

    if (!partyId) {
        console.error('Usage: pnpm topup -- <partyId> [bytes]')
        process.exit(1)
    }

    const balanceDelta = Number(bytesArg ?? BYTES_PER_AMULET)
    if (!Number.isInteger(balanceDelta)) {
        console.error(
            `Byte count must be a whole number, got ${JSON.stringify(bytesArg)}.`
        )
        process.exit(1)
    }

    const admin = await createAdminSdk()
    const account = await admin.traffic.topUpTraffic({
        accountId: partyId,
        balanceDelta,
        deduplicationId: `manual-topup-${Date.now()}`,
    })
    console.log(
        `Credited ${balanceDelta} bytes to ${partyId}; balance is now ${account.balance}`
    )
}

main().catch((error: unknown) => {
    console.error(error)
    process.exit(1)
})
