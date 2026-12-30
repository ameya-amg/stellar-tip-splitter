// src/lib/stellar.js
//
// All wallet + network logic lives here, separate from UI components.
// Network: Stellar TESTNET only.

import {
  isConnected,
  requestAccess,
  getNetworkDetails,
  signTransaction,
  WatchWalletChanges,
} from '@stellar/freighter-api'
import {
  Horizon,
  TransactionBuilder,
  Networks,
  Operation,
  Asset,
  BASE_FEE,
  StrKey,
} from '@stellar/stellar-sdk'

export const HORIZON_TESTNET_URL = 'https://horizon-testnet.stellar.org'
export const FRIENDBOT_URL = 'https://friendbot.stellar.org'
export const STROOPS_PER_XLM = 10_000_000n
export const BASE_RESERVE_STROOPS = 5_000_000n // 0.5 XLM per reserve unit
export const BASE_FEE_STROOPS = BigInt(BASE_FEE)

export { WatchWalletChanges, Networks }

const server = new Horizon.Server(HORIZON_TESTNET_URL)

const TX_ERROR_MESSAGES = {
  tx_bad_auth: 'Transaction signature failed. Make sure the connected Freighter account matches and try again.',
  tx_insufficient_balance: 'Insufficient XLM balance to cover the payments, reserves, and network fee.',
  tx_too_late: 'Transaction expired before it could be submitted. Please try again.',
  tx_bad_seq: 'Account sequence number is out of sync. Refresh your balance and try again.',
  tx_failed: 'One or more payment operations failed.',
}

const OP_ERROR_MESSAGES = {
  op_no_destination: 'One or more recipient accounts do not exist on Testnet yet. Fund them first via Friendbot.',
  op_underfunded: 'Insufficient spendable XLM balance to complete all payments.',
  op_low_reserve: 'Account balance would drop below Stellar minimum reserve.',
  op_bad_auth: 'Signature authorization failed for this operation.',
  op_src_not_authorized: 'Source account is not authorized for this asset.',
  op_line_full: 'Recipient cannot receive more of this asset.',
}

/**
 * Freighter v5 returns error objects ({ code, message, ext? }) rather than
 * plain strings. Extract a readable message safely.
 */
export function getFreighterErrorMessage(error, fallback = 'Freighter wallet error.') {
  if (!error) return fallback
  if (typeof error === 'string') return error
  if (typeof error?.message === 'string' && error.message.trim()) return error.message
  return fallback
}

/**
 * Parses a decimal XLM string into exact integer stroops (BigInt).
 * Accepts positive or zero values with at most 7 decimal places (no junk chars or scientific notation).
 * Returns null if the input is invalid.
 */
export function parseXlmToStroops(value) {
  if (value === null || value === undefined) return null
  const trimmed = String(value).trim()
  if (!trimmed) return null
  if (!/^(?:\d+(?:\.\d{1,7})?|\.\d{1,7})$/.test(trimmed)) return null

  const normalized = trimmed.startsWith('.') ? `0${trimmed}` : trimmed
  const [whole, frac = ''] = normalized.split('.')
  const fracPadded = frac.padEnd(7, '0')
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(fracPadded)
}

/**
 * Formats integer stroops (BigInt) back into a Stellar-compatible decimal string.
 * Never produces scientific notation.
 */
export function formatStroopsToXlm(stroops, { fixed7 = false } = {}) {
  const safe = stroops < 0n ? 0n : stroops
  const whole = safe / STROOPS_PER_XLM
  const frac = (safe % STROOPS_PER_XLM).toString().padStart(7, '0')
  if (fixed7) return `${whole}.${frac}`
  const trimmedFrac = frac.replace(/0+$/, '')
  return trimmedFrac ? `${whole}.${trimmedFrac}` : `${whole}`
}

/**
 * Splits totalStroops across `count` recipients without losing or creating stroops.
 * Any remainder stroops are distributed +1 to the first `remainder` recipients.
 */
export function splitStroopsEqually(totalStroops, count) {
  if (count <= 0 || totalStroops < 0n) return []
  const n = BigInt(count)
  const base = totalStroops / n
  const remainder = totalStroops % n
  return Array.from({ length: count }, (_, i) =>
    BigInt(i) < remainder ? base + 1n : base
  )
}

/**
 * Formats Horizon transaction errors into readable messages including raw result codes.
 */
export function formatHorizonError(err) {
  const resultCodes = err?.response?.data?.extras?.result_codes
  if (resultCodes) {
    const opCodes = Array.isArray(resultCodes.operations) ? resultCodes.operations : []
    const txCode = resultCodes.transaction

    const nonSuccessOps = opCodes.filter((c) => c && c !== 'op_success')
    if (nonSuccessOps.length > 0) {
      const uniqueOps = [...new Set(nonSuccessOps)]
      const friendly = uniqueOps.map((code) => OP_ERROR_MESSAGES[code] || code)
      return `${friendly.join(' ')} (${opCodes.join(', ')})`
    }

    if (txCode && txCode !== 'tx_success') {
      const friendly = TX_ERROR_MESSAGES[txCode]
      return friendly ? `${friendly} (${txCode})` : `Transaction rejected: ${txCode}`
    }
  }

  return err?.message || 'Unknown error while sending transaction.'
}

/**
 * Checks whether the Freighter browser extension is installed and available.
 */
export async function checkFreighterInstalled() {
  const result = await isConnected()
  return Boolean(!result.error && result.isConnected)
}

/**
 * Ensures Freighter is currently switched to Stellar Testnet.
 */
export async function assertTestnetNetwork() {
  const details = await getNetworkDetails()
  if (details.error) {
    throw new Error(getFreighterErrorMessage(details.error, 'Could not read Freighter network.'))
  }
  if (details.networkPassphrase !== Networks.TESTNET) {
    throw new Error(
      `Freighter is set to ${details.network || 'another network'}. Please switch Freighter to Testnet.`
    )
  }
  return details
}

/**
 * Connects to Freighter: requests permission, verifies Testnet,
 * and returns the active public key (address).
 */
export async function connectWallet() {
  const installed = await checkFreighterInstalled()
  if (!installed) {
    throw new Error(
      'Freighter wallet not found. Install the Freighter browser extension and refresh the page.'
    )
  }

  const access = await requestAccess()
  if (access.error) {
    throw new Error(getFreighterErrorMessage(access.error, 'Permission to connect was denied in Freighter.'))
  }
  if (!access.address) {
    throw new Error('Freighter did not return an account address.')
  }

  await assertTestnetNetwork()

  return access.address
}

/**
 * "Disconnect" — Freighter has no app-side disconnect API (the user
 * controls site access from inside the extension), so we just clear
 * local app state. This function exists for symmetry / clarity in the UI.
 */
export function disconnectWallet() {
  return true
}

/**
 * Fetches full native XLM balance details for a public key on testnet.
 * Returns exists: false for unfunded (404) accounts instead of throwing,
 * so the UI can prompt the user to fund via Friendbot.
 */
export async function fetchAccountDetails(publicKey) {
  try {
    const account = await server.loadAccount(publicKey)
    const native = account.balances.find((b) => b.asset_type === 'native')
    const balance = native ? native.balance : '0'
    const balanceStroops = parseXlmToStroops(balance) ?? 0n
    const sellingLiabilitiesStroops = parseXlmToStroops(native?.selling_liabilities ?? '0') ?? 0n

    const subentryCount = Number(account.subentry_count ?? 0)
    const numSponsoring = Number(account.num_sponsoring ?? 0)
    const numSponsored = Number(account.num_sponsored ?? 0)
    const reserveUnits = Math.max(2, 2 + subentryCount + numSponsoring - numSponsored)
    const reserveStroops = BigInt(reserveUnits) * BASE_RESERVE_STROOPS

    const lockedStroops = reserveStroops + sellingLiabilitiesStroops
    const spendableStroops = balanceStroops > lockedStroops ? balanceStroops - lockedStroops : 0n

    return {
      exists: true,
      balance,
      balanceStroops,
      reserveStroops,
      spendableStroops,
    }
  } catch (err) {
    if (err?.response?.status === 404) {
      return {
        exists: false,
        balance: '0',
        balanceStroops: 0n,
        reserveStroops: 0n,
        spendableStroops: 0n,
      }
    }
    throw err
  }
}

/**
 * Funds a brand-new testnet account using Friendbot.
 * Only works on TESTNET and only for accounts that don't exist yet.
 */
export async function fundWithFriendbot(publicKey) {
  const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`)
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Friendbot funding failed: ${body || res.statusText}`)
  }
  return res.json()
}

/**
 * Builds, signs (via Freighter), and submits a transaction that pays out
 * XLM to multiple recipients in a single ledger transaction.
 *
 * @param {string} senderPublicKey
 * @param {Array<{address: string, amount: string}>} recipients
 * @returns {Promise<{hash: string, ledger: number}>}
 */
export async function sendSplitPayment(senderPublicKey, recipients) {
  if (!recipients.length) throw new Error('Add at least one recipient.')

  const normalized = recipients.map((r, i) => {
    const address = String(r.address ?? '').trim()
    if (!isValidStellarAddress(address)) {
      throw new Error(`Recipient #${i + 1} has an invalid Stellar address.`)
    }
    const stroops = parseXlmToStroops(r.amount)
    if (stroops === null || stroops <= 0n) {
      throw new Error(`Recipient #${i + 1} must have a valid amount greater than 0 (max 7 decimals).`)
    }
    return {
      address,
      amount: formatStroopsToXlm(stroops),
    }
  })

  await assertTestnetNetwork()

  const sourceAccount = await server.loadAccount(senderPublicKey)

  const txBuilder = new TransactionBuilder(sourceAccount, {
    fee: String(Number(BASE_FEE) * normalized.length),
    networkPassphrase: Networks.TESTNET,
  })

  for (const { address, amount } of normalized) {
    txBuilder.addOperation(
      Operation.payment({
        destination: address,
        asset: Asset.native(),
        amount,
      })
    )
  }

  const transaction = txBuilder.setTimeout(60).build()
  const xdr = transaction.toXDR()

  const signResult = await signTransaction(xdr, {
    networkPassphrase: Networks.TESTNET,
    address: senderPublicKey,
  })
  if (signResult.error) {
    throw new Error(getFreighterErrorMessage(signResult.error, 'Transaction signing was rejected.'))
  }
  if (!signResult.signedTxXdr) {
    throw new Error('Freighter did not return a signed transaction.')
  }

  try {
    const signedTx = TransactionBuilder.fromXDR(signResult.signedTxXdr, Networks.TESTNET)
    const submitResult = await server.submitTransaction(signedTx)
    return { hash: submitResult.hash, ledger: submitResult.ledger }
  } catch (err) {
    throw new Error(formatHorizonError(err))
  }
}

/**
 * Validates a Stellar public key (G... address), including base32 and CRC16 checksum.
 */
export function isValidStellarAddress(address) {
  return typeof address === 'string' && StrKey.isValidEd25519PublicKey(address.trim())
}
