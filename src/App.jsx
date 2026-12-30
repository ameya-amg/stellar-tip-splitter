// src/App.jsx
import { useEffect, useState, useCallback } from 'react'
import WalletPanel from './components/WalletPanel'
import RecipientRow from './components/RecipientRow'
import SplitBeam from './components/SplitBeam'
import TxResult from './components/TxResult'
import {
  connectWallet,
  disconnectWallet,
  fetchAccountDetails,
  fundWithFriendbot,
  sendSplitPayment,
  isValidStellarAddress,
  parseXlmToStroops,
  formatStroopsToXlm,
  splitStroopsEqually,
  BASE_FEE_STROOPS,
  WatchWalletChanges,
  Networks,
} from './lib/stellar'

let nextRecipientId = 1
const makeRecipientId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `recipient-${nextRecipientId++}`

const emptyRecipient = () => ({ id: makeRecipientId(), address: '', amount: '' })

export default function App() {
  const [publicKey, setPublicKey] = useState(null)
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState('')

  const [accountExists, setAccountExists] = useState(null)
  const [balance, setBalance] = useState('0')
  const [reserveStroops, setReserveStroops] = useState(0n)
  const [spendableStroops, setSpendableStroops] = useState(0n)
  const [balanceLoading, setBalanceLoading] = useState(false)
  const [balanceError, setBalanceError] = useState('')
  const [funding, setFunding] = useState(false)

  const [recipients, setRecipients] = useState([emptyRecipient()])
  const [totalBill, setTotalBill] = useState('')
  const [splitError, setSplitError] = useState('')
  const [sending, setSending] = useState(false)
  const [txResult, setTxResult] = useState(null)

  const refreshBalance = useCallback(async (key) => {
    if (!key) return
    setBalanceLoading(true)
    setBalanceError('')
    try {
      const details = await fetchAccountDetails(key)
      setAccountExists(details.exists)
      setBalance(details.balance)
      setReserveStroops(details.reserveStroops)
      setSpendableStroops(details.spendableStroops)
    } catch (err) {
      console.error('Balance fetch failed:', err)
      setAccountExists(null)
      setBalanceError(err?.message || 'Failed to fetch balance from Horizon.')
    } finally {
      setBalanceLoading(false)
    }
  }, [])

  useEffect(() => {
    if (publicKey) refreshBalance(publicKey)
  }, [publicKey, refreshBalance])

  // Keep wallet address and network in sync if the user switches them in Freighter.
  useEffect(() => {
    if (!publicKey) return
    const watcher = new WatchWalletChanges(2000)
    watcher.watch(({ address, network, networkPassphrase, error }) => {
      if (error) return
      if (networkPassphrase && networkPassphrase !== Networks.TESTNET) {
        setConnectError(
          `Freighter switched to ${network || 'another network'}. Please switch back to Testnet.`
        )
        return
      }
      setConnectError('')
      if (address && address !== publicKey) {
        setPublicKey(address)
        setTxResult(null)
      }
    })
    return () => watcher.stop()
  }, [publicKey])

  const handleConnect = async () => {
    setConnecting(true)
    setConnectError('')
    try {
      const address = await connectWallet()
      setPublicKey(address)
    } catch (err) {
      setConnectError(err.message || 'Failed to connect wallet.')
    } finally {
      setConnecting(false)
    }
  }

  const handleDisconnect = () => {
    disconnectWallet()
    setPublicKey(null)
    setAccountExists(null)
    setBalance('0')
    setReserveStroops(0n)
    setSpendableStroops(0n)
    setBalanceError('')
    setConnectError('')
    setTxResult(null)
  }

  const handleFund = async () => {
    if (!publicKey) return
    setFunding(true)
    setConnectError('')
    try {
      await fundWithFriendbot(publicKey)
      await refreshBalance(publicKey)
    } catch (err) {
      setConnectError(err.message || 'Friendbot funding failed.')
    } finally {
      setFunding(false)
    }
  }

  const updateRecipient = (id, updated) => {
    setRecipients((prev) => prev.map((r) => (r.id === id ? updated : r)))
  }

  const removeRecipient = (id) => {
    setRecipients((prev) => prev.filter((r) => r.id !== id))
  }

  const addRecipient = () => {
    setRecipients((prev) => [...prev, emptyRecipient()])
  }

  const totalStroops = recipients.reduce((sum, r) => {
    const parsed = parseXlmToStroops(r.amount)
    return parsed !== null && parsed > 0n ? sum + parsed : sum
  }, 0n)

  const feeStroops = BASE_FEE_STROOPS * BigInt(recipients.length)
  const requiredStroops = totalStroops + feeStroops

  const allAddressesValid =
    recipients.length > 0 && recipients.every((r) => isValidStellarAddress(r.address))

  const allAmountsValid =
    recipients.length > 0 &&
    recipients.every((r) => {
      const stroops = parseXlmToStroops(r.amount)
      return stroops !== null && stroops > 0n
    })

  const recipientsValid = allAddressesValid && allAmountsValid

  const exceedsSpendable =
    Boolean(publicKey) &&
    accountExists === true &&
    !balanceError &&
    totalStroops > 0n &&
    requiredStroops > spendableStroops

  const networkMismatch = Boolean(connectError && connectError.includes('switched to'))

  const canSend =
    Boolean(publicKey) &&
    !networkMismatch &&
    accountExists === true &&
    !balanceError &&
    recipientsValid &&
    totalStroops > 0n &&
    !exceedsSpendable &&
    !sending

  const calculateEqualSplit = () => {
    setSplitError('')
    const parsed = parseXlmToStroops(totalBill)
    if (parsed === null || parsed <= 0n || recipients.length === 0) {
      setSplitError('Enter a positive XLM total (up to 7 decimal places).')
      return
    }
    if (parsed < BigInt(recipients.length)) {
      setSplitError(
        `Total is too small to split across ${recipients.length} recipients (minimum 0.0000001 XLM each).`
      )
      return
    }

    const shares = splitStroopsEqually(parsed, recipients.length)
    setRecipients((prev) =>
      prev.map((r, i) => ({
        ...r,
        amount: formatStroopsToXlm(shares[i]),
      }))
    )
  }

  const handleSend = async () => {
    if (!canSend) return
    setTxResult({ status: 'pending' })
    setSending(true)
    try {
      const { hash, ledger } = await sendSplitPayment(publicKey, recipients)
      setTxResult({ status: 'success', hash, ledger })
      await refreshBalance(publicKey)
    } catch (err) {
      setTxResult({
        status: 'error',
        message: err?.message || 'Unknown error while sending transaction.',
      })
    } finally {
      setSending(false)
    }
  }

  const getDisabledReason = () => {
    if (!publicKey || sending || canSend) return ''
    if (networkMismatch) return 'Switch Freighter back to Testnet to send.'
    if (balanceLoading) return 'Loading account balance…'
    if (balanceError) return 'Unable to verify balance right now.'
    if (accountExists === false) return 'Fund your testnet wallet via Friendbot first.'
    if (!allAddressesValid) return 'Enter valid Stellar G… addresses for all recipients.'
    if (!allAmountsValid) return 'Enter valid amounts > 0 (max 7 decimal places) for all recipients.'
    if (exceedsSpendable) {
      return `Exceeds spendable balance (${formatStroopsToXlm(spendableStroops)} XLM available after ${formatStroopsToXlm(reserveStroops)} XLM reserve; fee is ${formatStroopsToXlm(feeStroops)} XLM).`
    }
    return ''
  }

  const disabledReason = getDisabledReason()

  return (
    <div className="min-h-screen bg-space-900 text-white">
      <div className="mx-auto max-w-2xl px-4 py-10 sm:py-16">
        {/* Header */}
        <header className="mb-8">
          <p className="font-mono text-xs uppercase tracking-widest text-stellarblue-400">
            Stellar · Testnet
          </p>
          <h1 className="mt-2 text-3xl font-bold tracking-tight sm:text-4xl">
            Tip Splitter
          </h1>
          <p className="mt-2 max-w-md text-sm text-mist">
            One payment, forked into many. Connect a wallet, list your recipients, and
            settle the whole split in a single Stellar transaction.
          </p>
        </header>

        {/* Wallet */}
        <section className="mb-6">
          <WalletPanel
            publicKey={publicKey}
            balance={balance}
            accountExists={accountExists}
            spendableStroops={spendableStroops}
            balanceError={balanceError}
            balanceLoading={balanceLoading}
            onConnect={handleConnect}
            onDisconnect={handleDisconnect}
            onFund={handleFund}
            onRetryBalance={() => refreshBalance(publicKey)}
            funding={funding}
            connecting={connecting}
          />
          {connectError && (
            <p className="mt-2 font-mono text-xs text-red-400">{connectError}</p>
          )}
        </section>

        {/* Split console */}
        <section className="rounded-2xl border border-space-600 bg-space-800 p-5 sm:p-6">
          <div className="mb-5 flex items-center gap-4">
            <SplitBeam count={recipients.length} />
            <div>
              <h2 className="text-sm font-semibold uppercase tracking-wider text-mist">
                Recipients
              </h2>
              <p className="font-mono text-xs text-mist">
                {recipients.length} {recipients.length === 1 ? 'destination' : 'destinations'} · total{' '}
                <span className="text-flare-400">
                  {formatStroopsToXlm(totalStroops, { fixed7: true })} XLM
                </span>
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-mist/70">
                Network fee: {formatStroopsToXlm(feeStroops)} XLM
              </p>
            </div>
          </div>

          <div className="mb-5 rounded-xl border border-space-600 bg-space-900 p-4">
            <h3 className="mb-3 text-sm font-semibold text-white">
              Equal Split Calculator
            </h3>

            <input
              type="text"
              inputMode="decimal"
              placeholder="Enter total amount (XLM)"
              value={totalBill}
              onChange={(e) => {
                setTotalBill(e.target.value)
                if (splitError) setSplitError('')
              }}
              className="w-full rounded-lg border border-space-600 bg-space-800 px-3 py-2 font-mono text-sm text-white placeholder:text-mist/50 focus:outline-none focus:ring-2 focus:ring-stellarblue-500/50"
            />
            {splitError && (
              <p className="mt-2 font-mono text-xs text-red-400">{splitError}</p>
            )}

            <button
              type="button"
              onClick={calculateEqualSplit}
              className="mt-3 w-full rounded-lg bg-flare-500 py-2 text-sm font-semibold text-space-950 transition hover:bg-flare-400"
            >
              Auto Split
            </button>
          </div>

          <div className="space-y-3">
            {recipients.map((r, i) => (
              <RecipientRow
                key={r.id}
                index={i}
                recipient={r}
                onChange={(updated) => updateRecipient(r.id, updated)}
                onRemove={() => removeRecipient(r.id)}
                removable={recipients.length > 1}
              />
            ))}
          </div>

          <button
            type="button"
            onClick={addRecipient}
            className="mt-4 w-full rounded-lg border border-dashed border-space-600 py-2 text-xs font-semibold text-mist transition hover:border-stellarblue-500 hover:text-stellarblue-400"
          >
            + Add recipient
          </button>

          <button
            type="button"
            onClick={handleSend}
            disabled={!canSend}
            className="mt-5 w-full rounded-lg bg-flare-500 py-3 text-sm font-bold text-space-950 shadow-flareglow transition hover:bg-flare-400 disabled:cursor-not-allowed disabled:bg-space-600 disabled:text-mist disabled:shadow-none"
          >
            {sending
              ? 'Sending…'
              : !publicKey
              ? 'Connect wallet to send'
              : `Send split payment · ${formatStroopsToXlm(totalStroops)} XLM`}
          </button>

          {disabledReason && (
            <p
              className={`mt-2 text-center font-mono text-xs ${
                exceedsSpendable || networkMismatch || balanceError
                  ? 'text-red-400'
                  : 'text-mist/80'
              }`}
            >
              {disabledReason}
            </p>
          )}
        </section>

        {/* Transaction feedback */}
        {txResult && (
          <section className="mt-6">
            <TxResult result={txResult} />
          </section>
        )}

        <footer className="mt-12 text-center font-mono text-xs text-mist/60">
          Built on Stellar Testnet · Requires the Freighter wallet extension
        </footer>
      </div>
    </div>
  )
}
