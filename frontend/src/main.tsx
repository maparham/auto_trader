import './lib/legacyStorageKeys.ts'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ClerkProvider, SignedIn, SignedOut } from '@clerk/clerk-react'
import './index.css'
import App from './App.tsx'
import SnapshotApp from './SnapshotApp.tsx'
import ClerkTokenBridge from './components/ClerkTokenBridge.tsx'
import AccountGate from './components/AccountGate.tsx'
import ImpersonationBanner from './components/ImpersonationBanner.tsx'
import ShellAuthHandoff from './components/ShellAuthHandoff.tsx'
import ShellTicketSignIn from './components/ShellTicketSignIn.tsx'
import DemoApp from './DemoApp.tsx'
import { CLERK_ENABLED } from './lib/authToken.ts'
import { parseSnapshotParams } from './lib/snapshotBoot.ts'
import { parseShellAuthParams } from './lib/shellAuthBoot.ts'
import { shouldShowSignIn } from './lib/demoBoot.ts'
import { isDemoPreview } from './lib/demoPreview.ts'
import { shouldBootMobile } from './lib/mobileBoot.ts'
import { shouldBootAdmin } from './lib/adminBoot.ts'
import AppAuthCallbackPage from './components/AppAuthCallbackPage.tsx'
import { shouldBootAppAuthCallback } from './lib/appAuthCallbackBoot.ts'
import { startShellStatusMirror } from './lib/shellStatus.ts'
import { lazyChunk } from './components/lazyChunk.tsx'
import { installBackspaceGuard } from './lib/backspaceGuard.ts'

// Backspace outside a text field must never navigate back (WKWebView does).
installBackspaceGuard()

// Boot modes other than the desktop app load their own chunk.
const MobileApp = lazyChunk(() => import('./mobile/MobileApp.tsx'))
const AdminApp = lazyChunk(() => import('./admin/AdminApp.tsx'))

// A tab opened before a deploy asks for chunk hashes the new deploy no longer
// serves (the rule editor loads lazily). Reload once to pick up the new
// build; the timestamp guard stops a loop if the reload fails the same way.
window.addEventListener('vite:preloadError', (event) => {
  const KEY = 'chunkReloadAt'
  try {
    const last = Number(sessionStorage.getItem(KEY) ?? 0)
    if (Date.now() - last < 10_000) return
    sessionStorage.setItem(KEY, String(Date.now()))
  } catch {
    return
  }
  event.preventDefault()
  window.location.reload()
})

// The publishable key doubles as the feature switch: unset (local dev) renders
// exactly the pre-auth tree — no provider, no sign-in, no behavior change.
const clerkKey = (
  import.meta as unknown as { env?: { VITE_CLERK_PUBLISHABLE_KEY?: string } }
).env?.VITE_CLERK_PUBLISHABLE_KEY

// The headless snapshot boot (?snapshot=1&broker=..&epic=..) renders OUTSIDE
// the Clerk tree in all cases — its auth token comes from the URL, not Clerk.
const snapshotParams = parseSnapshotParams(window.location.search)

// The shell browser-auth handoff boot (?shell_auth=1&port=..&state=..): a
// Chrome tab opened by the native shell to mint and forward a sign-in ticket.
const shellAuthParams = parseShellAuthParams(window.location.search)

// The Clerk cards otherwise title themselves after the dashboard's application
// name, which still reads "Auto Trader"; the product is Chartkar.
const CLERK_TEXT = {
  signIn: {
    start: { title: 'Sign in to Chartkar', subtitle: 'Welcome back' },
  },
  signUp: {
    start: { title: 'Create your Chartkar account', subtitle: 'Free to start' },
  },
}

// Decided once so both the Clerk-enabled and no-Clerk fallback branches agree.
const bootMobile = shouldBootMobile()

// ?demo=preview: an admin looking at the published demo from a signed-in tab
// (Settings > Public demo > View). It renders the visitor's DemoApp, but on
// its own workspace key namespace - see lib/demoPreview.ts. Deliberately
// OUTSIDE AccountGate: the preview has no account state to gate, and staying
// out keeps it from hydrating the signed-in workspace it is standing in for.
const bootDemoPreview = isDemoPreview()

// The admin console at /admin. Unlike the snapshot boot it renders INSIDE the
// Clerk tree (it needs ClerkTokenBridge to have run so apiFetch carries a
// token), and the path wins over the mobile boot.
const bootAdmin = shouldBootAdmin()

// /app-auth/callback opened in a browser instead of the Android app: a static
// notice, rendered outside the Clerk tree so Clerk never sees the ticket.
const bootAppAuthCallback = shouldBootAppAuthCallback()

// Colour the native shell's menu-bar glyph by live-engine status. No-op in a
// plain browser.
startShellStatusMirror()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {bootAppAuthCallback ? (
      <AppAuthCallbackPage />
    ) : snapshotParams ? (
      <SnapshotApp />
    ) : CLERK_ENABLED && clerkKey ? (
      <ClerkProvider publishableKey={clerkKey} afterSignOutUrl="/" localization={CLERK_TEXT}>
        <ClerkTokenBridge />
        <SignedIn>
          {shellAuthParams ? (
            <ShellAuthHandoff params={shellAuthParams} />
          ) : bootDemoPreview ? (
            <DemoApp preview mobile={bootMobile} />
          ) : (
            <AccountGate>
              <ImpersonationBanner />
              {bootAdmin ? <AdminApp /> : bootMobile ? <MobileApp /> : <App />}
            </AccountGate>
          )}
        </SignedIn>
        <SignedOut>
          {shellAuthParams || shouldShowSignIn(window.location.search) ? (
            <ShellTicketSignIn />
          ) : (
            <DemoApp mobile={bootMobile} />
          )}
        </SignedOut>
      </ClerkProvider>
    ) : bootDemoPreview ? (
      <DemoApp preview mobile={bootMobile} />
    ) : bootAdmin ? (
      <AdminApp />
    ) : bootMobile ? (
      <MobileApp />
    ) : (
      <App />
    )}
  </StrictMode>,
)
