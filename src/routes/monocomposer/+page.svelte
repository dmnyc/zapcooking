<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/stores';
  import { get } from 'svelte/store';
  import qrcode from 'qrcode-generator';
  import type { Event as NostrEvent, EventTemplate } from 'nostr-tools';
  import { ndk, userPublickey } from '$lib/nostr';
  import { theme } from '$lib/themeStore';
  import { mountMonoComposer, type MonoTab } from '$lib/sidecar/mount';
  import SunIcon from 'phosphor-svelte/lib/Sun';
  import MoonIcon from 'phosphor-svelte/lib/Moon';
  import SignOutIcon from 'phosphor-svelte/lib/SignOut';
  import CreateMenuButton from '../../components/CreateMenuButton.svelte';
  import {
    connectBunker,
    createMonocomposerNdkSigner,
    restoreNip46Session,
    startNostrConnect,
    type MonocomposerSigner,
    type SavedNip46Session
  } from '$lib/monocomposer/nip46Client';
  import type { PageData } from './$types';

  export let data: PageData;

  const SESSION_STORAGE_KEY = 'zc_monocomposer_signer_session';
  const TABS: MonoTab[] = ['notes', 'polls', 'recipes', 'reads'];

  interface AuthUser {
    pubkey: string;
    name: string;
    domain: 'zap.cooking' | 'sidecar.top';
    nip05: string;
  }

  let authUser: AuthUser | null = null;
  let activeSigner: MonocomposerSigner | null = null;
  let composerBooted = false;
  let composerOpen = false;
  let composerContainer: HTMLDivElement | null = null;
  let composerHandle: { destroy(): void; setTab(tab: MonoTab): void; showDrafts(): void } | null = null;
  let mountError = '';

  // Sign-in UI state
  let signinTab: 'nip07' | 'nip46' = 'nip07';
  let hasNip07 = false;
  let busy = false;
  let gateStatus = '';
  let gateStatusKind: '' | 'err' | 'ok' = '';
  let bunkerUri = '';
  let qrVisible = false;
  let qrUri = '';
  let qrCopied = false;
  let qrCanvas: HTMLCanvasElement | null = null;
  let activeQrSession: { uri: string; cancel: () => void } | null = null;
  let authUrlBanner = '';

  // Topbar controls
  let darkMode = true;
  let dryRun = false;

  let activeTab: MonoTab = 'notes';
  let lastTabParam: string | null = null;
  $: {
    const nextParam = $page.url.searchParams.get('tab');
    if (nextParam !== lastTabParam) {
      lastTabParam = nextParam;
      if (TABS.includes(nextParam as MonoTab)) {
        activeTab = nextParam as MonoTab;
        if (composerOpen && composerHandle) {
          composerHandle.setTab(activeTab);
        }
      }
    }
  }

  function syncThemeFlag() {
    if (!browser) return;
    darkMode = theme.getResolvedTheme() === 'dark';
  }

  function toggleTheme() {
    const next = darkMode ? 'light' : 'dark';
    theme.setTheme(next);
    darkMode = next === 'dark';
  }

  function setStatus(msg: string, kind: '' | 'err' | 'ok' = '') {
    gateStatus = msg;
    gateStatusKind = kind;
  }

  function saveSignerSession(signer: MonocomposerSigner) {
    try {
      if (signer.type === 'nip07') {
        sessionStorage.setItem(
          SESSION_STORAGE_KEY,
          JSON.stringify({ type: 'nip07', pubkey: signer.pubkey })
        );
      } else if (signer.type === 'nip46' && signer.serialize) {
        sessionStorage.setItem(
          SESSION_STORAGE_KEY,
          JSON.stringify({ type: 'nip46', nip46: signer.serialize() })
        );
      }
    } catch {
      // ignore storage errors
    }
  }

  function clearSignerSession() {
    try {
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  async function apiPost(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch('/api/monocomposer/auth', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const err = new Error(String(json.error || `Request failed (${res.status})`)) as Error & {
        code?: string;
        status?: number;
      };
      err.code = typeof json.code === 'string' ? json.code : undefined;
      err.status = res.status;
      throw err;
    }
    return json;
  }

  function makeNip07Signer(pubkey: string): MonocomposerSigner {
    const nostr = (window as unknown as {
      nostr?: {
        getPublicKey: () => Promise<string>;
        signEvent: (ev: EventTemplate) => Promise<NostrEvent>;
        nip44?: {
          encrypt: (pk: string, plain: string) => Promise<string>;
          decrypt: (pk: string, cipher: string) => Promise<string>;
        };
      };
    }).nostr;
    if (!nostr) throw new Error('No NIP-07 browser extension detected.');
    return {
      type: 'nip07',
      pubkey,
      signEvent: (ev) => nostr.signEvent(ev),
      nip44Encrypt: nostr.nip44 ? (pk, plain) => nostr.nip44!.encrypt(pk, plain) : undefined,
      nip44Decrypt: nostr.nip44 ? (pk, cipher) => nostr.nip44!.decrypt(pk, cipher) : undefined
    };
  }

  function makeNip46Signer(client: ReturnType<typeof restoreNip46Session>): MonocomposerSigner {
    if (!client) throw new Error('NIP-46 client not initialized.');
    return {
      type: 'nip46',
      pubkey: client.userPubkey,
      signEvent: (ev) => client.signEvent(ev),
      nip44Encrypt: (pk, plain) => client.nip44Encrypt(pk, plain),
      nip44Decrypt: (pk, cipher) => client.nip44Decrypt(pk, cipher),
      disconnect: () => client.disconnect(),
      serialize: () => client.serialize()
    };
  }

  async function completeServerChallenge(signer: MonocomposerSigner): Promise<AuthUser> {
    setStatus('Checking zap.cooking / sidecar.top NIP-05…');
    const ch = await apiPost({ action: 'challenge', pubkey: signer.pubkey });
    const nonce = String(ch.nonce || '');
    if (!nonce) throw new Error('Server did not return a sign-in challenge.');

    setStatus('Approve the sign-in request in your signer…');
    const authUrl = new URL('/api/monocomposer/auth', location.origin).href;
    const signed = await signer.signEvent({
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['u', authUrl],
        ['method', 'POST'],
        ['challenge', nonce]
      ],
      content: 'Sign in to Zap Cooking Monocomposer'
    });

    setStatus('Verifying signature…');
    const verified = await apiPost({ action: 'verify', event: signed });
    return {
      pubkey: String(verified.pubkey),
      name: String(verified.name),
      domain: verified.domain === 'sidecar.top' ? 'sidecar.top' : 'zap.cooking',
      nip05: String(verified.nip05)
    };
  }

  async function bootComposer(user: AuthUser, signer: MonocomposerSigner) {
    authUser = user;
    activeSigner = signer;
    saveSignerSession(signer);
    authUrlBanner = '';
    setStatus('');

    // Wire the authenticated signer into NDK so Sidecar hostCall (`ownerSign`)
    // signs and publishes with this exact account.
    const $ndk = get(ndk);
    $ndk.signer = createMonocomposerNdkSigner(signer);
    userPublickey.set(user.pubkey);

    composerBooted = true;
    await openComposerOn(activeTab);
  }

  function closeComposerWindow() {
    composerHandle?.destroy();
    composerHandle = null;
    composerOpen = false;
  }

  async function openComposerOn(tab: MonoTab, openDraftsPane = false) {
    activeTab = tab;
    if (composerOpen && composerHandle) {
      if (openDraftsPane) {
        composerHandle.showDrafts();
      } else {
        composerHandle.setTab(tab);
      }
      return;
    }

    composerOpen = true;
    mountError = '';
    await tick();

    if (!composerContainer) return;
    composerHandle?.destroy();
    composerHandle = null;
    try {
      composerHandle = await mountMonoComposer(composerContainer, {
        tab: activeTab,
        live: !dryRun,
        devReplyTo: true,
        onClose: closeComposerWindow,
        onTabChange: (nextTab) => {
          activeTab = nextTab;
        }
      });
      if (openDraftsPane) {
        composerHandle.showDrafts();
      }
    } catch (e) {
      mountError = String((e as Error)?.message || e);
      console.error('[monocomposer] mount failed', e);
    }
  }

  async function toggleDryRun() {
    dryRun = !dryRun;
    try {
      if (dryRun) localStorage.setItem('zapcooking_compose_dry', '1');
      else localStorage.removeItem('zapcooking_compose_dry');
    } catch {
      // ignore
    }
    if (composerBooted && composerOpen && composerContainer && authUser && activeSigner) {
      composerHandle?.destroy();
      composerHandle = null;
      composerHandle = await mountMonoComposer(composerContainer, {
        tab: activeTab,
        live: !dryRun,
        devReplyTo: true,
        onClose: closeComposerWindow,
        onTabChange: (nextTab) => {
          activeTab = nextTab;
        }
      });
    }
  }

  async function handleNip07SignIn() {
    if (busy) return;
    const nostr = (window as unknown as { nostr?: { getPublicKey: () => Promise<string> } }).nostr;
    if (!nostr) {
      setStatus('No NIP-07 extension found. Install Sidecar, Alby, or nos2x, or use NIP-46.', 'err');
      return;
    }
    busy = true;
    try {
      setStatus('Requesting public key from extension…');
      const pubkey = (await nostr.getPublicKey()).trim().toLowerCase();
      const signer = makeNip07Signer(pubkey);
      const user = await completeServerChallenge(signer);
      await bootComposer(user, signer);
    } catch (e) {
      setStatus(String((e as Error)?.message || e), 'err');
    } finally {
      busy = false;
    }
  }

  async function handleBunkerConnect() {
    if (busy) return;
    const uri = bunkerUri.trim();
    if (!uri) {
      setStatus('Paste a bunker:// URI from your remote signer.', 'err');
      return;
    }
    busy = true;
    authUrlBanner = '';
    try {
      setStatus('Connecting to remote signer…');
      const client = await connectBunker(uri, {
        onAuthUrl: (u) => {
          authUrlBanner = u;
        }
      });
      const signer = makeNip46Signer(client);
      try {
        const user = await completeServerChallenge(signer);
        await bootComposer(user, signer);
      } catch (err) {
        client.disconnect();
        throw err;
      }
    } catch (e) {
      setStatus(String((e as Error)?.message || e), 'err');
    } finally {
      busy = false;
    }
  }

  function renderQrCanvas(text: string) {
    if (!qrCanvas) return;
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const size = 212;
    const margin = 10;
    const cell = (size - margin * 2) / count;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    qrCanvas.width = size * dpr;
    qrCanvas.height = size * dpr;
    qrCanvas.style.width = `${size}px`;
    qrCanvas.style.height = `${size}px`;
    const ctx = qrCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#111111';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) {
          ctx.fillRect(margin + c * cell, margin + r * cell, Math.ceil(cell), Math.ceil(cell));
        }
      }
    }
  }

  async function handleStartQr() {
    activeQrSession?.cancel();
    activeQrSession = null;
    authUrlBanner = '';
    setStatus('Scan the QR code with your Nostr signer app (Sidecar iOS, Amber, Primal, nsec.app)…');

    const session = startNostrConnect({
      name: 'Zap Cooking Monocomposer',
      url: location.origin,
      onAuthUrl: (u) => {
        authUrlBanner = u;
      }
    });
    activeQrSession = session;
    qrUri = session.uri;
    qrVisible = true;
    qrCopied = false;
    await tick();
    renderQrCanvas(session.uri);

    try {
      const client = await session.promise;
      activeQrSession = null;
      const signer = makeNip46Signer(client);
      try {
        const user = await completeServerChallenge(signer);
        qrVisible = false;
        await bootComposer(user, signer);
      } catch (err) {
        client.disconnect();
        throw err;
      }
    } catch (e) {
      if (activeQrSession === session) activeQrSession = null;
      const msg = String((e as Error)?.message || e);
      if (!/disconnected/i.test(msg)) {
        setStatus(msg, 'err');
      }
    }
  }

  async function copyQrUri() {
    if (!qrUri) return;
    try {
      await navigator.clipboard.writeText(qrUri);
      qrCopied = true;
      setTimeout(() => {
        qrCopied = false;
      }, 2000);
    } catch {
      // ignore
    }
  }

  async function handleSignOut() {
    activeQrSession?.cancel();
    activeQrSession = null;
    activeSigner?.disconnect?.();
    activeSigner = null;
    composerHandle?.destroy();
    composerHandle = null;
    composerOpen = false;
    composerBooted = false;
    authUser = null;
    authUrlBanner = '';
    qrVisible = false;
    clearSignerSession();

    const $ndk = get(ndk);
    $ndk.signer = undefined;
    userPublickey.set('');

    try {
      await apiPost({ action: 'logout' });
    } catch {
      // ignore
    }
    setStatus('Signed out.', 'ok');
  }

  async function tryRestoreSession() {
    const initial = data.initialAuth;
    if (!initial?.authenticated || !initial.pubkey || !initial.nip05 || !initial.name || !initial.domain) {
      return;
    }

    let saved: { type?: string; pubkey?: string; nip46?: SavedNip46Session } | null = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(SESSION_STORAGE_KEY) || 'null');
    } catch {
      saved = null;
    }

    const user: AuthUser = {
      pubkey: initial.pubkey,
      name: initial.name,
      domain: initial.domain,
      nip05: initial.nip05
    };

    if (saved?.type === 'nip07' && saved.pubkey === user.pubkey && (window as unknown as { nostr?: unknown }).nostr) {
      try {
        const signer = makeNip07Signer(user.pubkey);
        await bootComposer(user, signer);
        return;
      } catch {
        // Fall through to gate
      }
    }

    if (saved?.type === 'nip46' && saved.nip46 && saved.nip46.userPubkey === user.pubkey) {
      try {
        const client = restoreNip46Session(saved.nip46, {
          onAuthUrl: (u) => {
            authUrlBanner = u;
          }
        });
        if (client) {
          await bootComposer(user, makeNip46Signer(client));
          return;
        }
      } catch {
        // Fall through to gate
      }
    }

    // Server session is valid, but signer wasn't present in this tab's sessionStorage.
    setStatus(`Verified as ${user.nip05}. Reconnect your signer to start composing.`, 'ok');
  }

  onMount(() => {
    let disposed = false;
    syncThemeFlag();
    const onAppearance = () => syncThemeFlag();
    document.addEventListener('zapcooking:appearancechange', onAppearance);

    dryRun =
      $page.url.searchParams.has('dry') ||
      (typeof localStorage !== 'undefined' && localStorage.getItem('zapcooking_compose_dry') === '1');

    void (async () => {
      // Give NIP-07 extensions a brief moment to inject window.nostr if still initializing.
      hasNip07 = !!(window as unknown as { nostr?: unknown }).nostr;
      if (!hasNip07) {
        await new Promise((r) => setTimeout(r, 250));
        if (disposed) return;
        hasNip07 = !!(window as unknown as { nostr?: unknown }).nostr;
      }

      if (!disposed) {
        await tryRestoreSession();
      }
    })();

    return () => {
      disposed = true;
      document.removeEventListener('zapcooking:appearancechange', onAppearance);
    };
  });

  onDestroy(() => {
    activeQrSession?.cancel();
    activeQrSession = null;
    activeSigner?.disconnect?.();
    composerHandle?.destroy();
    composerHandle = null;
  });
</script>

<svelte:head>
  <title>Zap Cooking Monocomposer</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<div class="mono-standalone">
  <header class="mono-topbar" class:is-authed={Boolean(authUser && activeSigner)}>
    <div class="mono-brand">
      <img
        src="/zapcooking-text-light.svg"
        alt="Zap Cooking"
        class="mono-brand-logo mono-brand-logo--light"
      />
      <img
        src="/zapcooking-text-dark.svg"
        alt="Zap Cooking"
        class="mono-brand-logo mono-brand-logo--dark"
      />
      <span class="mono-brand-pill">Monocomposer</span>
    </div>

    {#if authUser && activeSigner}
      <div class="mono-topbar-session">
        <div class="mono-topbar-identity">
          <span class="mono-nip05-badge" title={authUser.nip05}>{authUser.nip05}</span>
          <span class="mono-signer-tag">{activeSigner.type === 'nip46' ? 'NIP-46' : 'NIP-07'}</span>
        </div>
        <button
          type="button"
          class="mono-top-btn"
          class:is-warn={dryRun}
          aria-pressed={dryRun}
          title="Keep posts off relays while testing"
          on:click={toggleDryRun}
        >
          {dryRun ? 'Dry run: ON' : 'Live'}
        </button>
      </div>
    {/if}

    <div class="mono-topbar-actions">
      <button
        type="button"
        class="mono-top-btn mono-top-btn-ghost mono-top-btn-iconable"
        aria-label={darkMode ? 'Switch to light theme' : 'Switch to dark theme'}
        title={darkMode ? 'Light mode' : 'Dark mode'}
        on:click={toggleTheme}
      >
        <span class="mono-btn-icon" aria-hidden="true">
          {#if darkMode}
            <SunIcon size={15} weight="bold" />
          {:else}
            <MoonIcon size={15} weight="bold" />
          {/if}
        </span>
        <span class="mono-btn-label">{darkMode ? 'Light' : 'Dark'}</span>
      </button>

      {#if authUser && activeSigner}
        <button
          type="button"
          class="mono-top-btn mono-top-btn-ghost mono-top-btn-iconable"
          aria-label="Sign out"
          title="Sign out"
          on:click={handleSignOut}
        >
          <span class="mono-btn-icon" aria-hidden="true">
            <SignOutIcon size={15} weight="bold" />
          </span>
          <span class="mono-btn-label">Sign out</span>
        </button>
      {/if}
    </div>
  </header>

  {#if authUrlBanner}
    <div class="mono-auth-url" role="status">
      Remote signer requested approval:
      <a href={authUrlBanner} target="_blank" rel="noreferrer noopener">Open signer prompt ↗</a>
    </div>
  {/if}

  <div class="mono-body">
    {#if !composerBooted}
      <section class="mono-gate" aria-label="Sign in to Zap Cooking Monocomposer">
        <div class="mono-gate-head">
          <span class="mono-gate-eyebrow">zap.cooking or sidecar.top NIP-05 required</span>
          <h1 class="mono-gate-title">Zap Cooking Monocomposer</h1>
          <p class="mono-gate-sub">
            Standalone composer for Notes, Polls, Recipes, and Reads — with Memeify photo adjustments
            and curated kitchen fonts. Sign in with an account holding a
            <strong>zap.cooking</strong> or <strong>sidecar.top</strong> NIP-05.
          </p>
        </div>

        <div class="mono-signin-tabs" role="tablist" aria-label="Sign-in method">
          <button
            type="button"
            class="mono-signin-tab"
            class:active={signinTab === 'nip07'}
            role="tab"
            aria-selected={signinTab === 'nip07'}
            on:click={() => (signinTab = 'nip07')}
          >
            NIP-07 Extension
          </button>
          <button
            type="button"
            class="mono-signin-tab"
            class:active={signinTab === 'nip46'}
            role="tab"
            aria-selected={signinTab === 'nip46'}
            on:click={() => (signinTab = 'nip46')}
          >
            NIP-46 Signer
          </button>
        </div>

        {#if signinTab === 'nip07'}
          <div class="mono-signin-pane" role="tabpanel">
            <button
              type="button"
              class="mono-primary-btn"
              disabled={busy}
              on:click={handleNip07SignIn}
            >
              {busy ? 'Signing in…' : 'Sign in with NIP-07'}
            </button>
            <p class="mono-gate-hint">
              {#if hasNip07}
                Browser Nostr signer detected (Sidecar, Alby, nos2x, etc.).
              {:else}
                Uses your browser’s Nostr signer extension (Sidecar, Alby, nos2x, etc.).
              {/if}
            </p>
          </div>
        {:else}
          <div class="mono-signin-pane" role="tabpanel">
            <div>
              <label class="mono-field-label" for="mono-bunker-uri">Bunker URI</label>
              <div class="mono-input-row">
                <input
                  id="mono-bunker-uri"
                  type="text"
                  bind:value={bunkerUri}
                  placeholder="bunker://… ?relay=wss://…"
                  autocomplete="off"
                  spellcheck="false"
                  disabled={busy}
                />
                <button
                  type="button"
                  class="mono-primary-btn mono-inline-btn"
                  disabled={busy}
                  on:click={handleBunkerConnect}
                >
                  Connect
                </button>
              </div>
            </div>

            <div class="mono-divider">or scan with a signer</div>

            <button
              type="button"
              class="mono-top-btn mono-full-btn"
              disabled={busy}
              on:click={handleStartQr}
            >
              {qrVisible ? 'Refresh nostrconnect:// QR code' : 'Show nostrconnect:// QR code'}
            </button>

            {#if qrVisible}
              <div class="mono-qr-wrap">
                <canvas
                  bind:this={qrCanvas}
                  width="212"
                  height="212"
                  aria-label="Nostr Connect QR code"
                ></canvas>
                <div class="mono-qr-uri-row">
                  <input type="text" value={qrUri} readonly aria-label="Nostr Connect URI" />
                  <button type="button" class="mono-top-btn" on:click={copyQrUri}>
                    {qrCopied ? 'Copied' : 'Copy URI'}
                  </button>
                </div>
              </div>
            {/if}
          </div>
        {/if}

        {#if gateStatus}
          <p
            class="mono-gate-status"
            class:is-err={gateStatusKind === 'err'}
            class:is-ok={gateStatusKind === 'ok'}
            role="status"
            aria-live="polite"
          >
            {gateStatus}
          </p>
        {/if}
      </section>
    {:else if composerOpen}
      <div class="mono-composer-shell">
        {#if mountError}
          <p class="mono-mount-error" role="alert">
            The composer failed to load: {mountError}
          </p>
        {/if}
        <div bind:this={composerContainer} class="mono-composer-mount"></div>
      </div>
    {:else}
      <section class="mono-closed-stage" aria-label="Composer closed">
        <p class="mono-closed-title">Composer closed</p>
        <p class="mono-closed-sub">
          Use the <strong>+</strong> button in the bottom-right corner to open a Post, Recipe,
          Article, or Drafts.
        </p>
      </section>
    {/if}
  </div>

  {#if composerBooted}
    <CreateMenuButton
      variant="floating"
      disableGoLive={true}
      className={composerOpen ? 'mono-fab mono-fab--composer-open' : 'mono-fab'}
      onSelectTab={(tab) => void openComposerOn(tab)}
      onSelectDrafts={() => void openComposerOn(activeTab, true)}
    />
  {/if}
</div>

<style>
  .mono-standalone {
    min-height: 100vh;
    background: var(--color-bg-primary);
    color: var(--color-text-primary);
    display: flex;
    flex-direction: column;
    --bottom-nav-height: 0px;
  }

  .mono-topbar {
    position: sticky;
    top: 0;
    z-index: 40;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px 14px;
    padding: 12px 20px;
    background: var(--color-bg-secondary);
    border-bottom: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.22));
  }

  .mono-brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }

  .mono-brand-logo {
    height: 14px;
    width: auto;
    display: block;
    flex-shrink: 0;
  }

  .mono-brand-logo--dark {
    display: none;
  }

  :global(.dark) .mono-brand-logo--light {
    display: none;
  }

  :global(.dark) .mono-brand-logo--dark {
    display: block;
  }

  .mono-brand-pill {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--color-primary);
    border: 1px solid color-mix(in srgb, var(--color-primary) 45%, transparent);
    background: color-mix(in srgb, var(--color-primary) 10%, transparent);
    border-radius: 999px;
    padding: 2px 9px;
    white-space: nowrap;
  }

  .mono-topbar-session {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-inline-start: auto;
    min-width: 0;
  }

  .mono-topbar-identity {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .mono-topbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .mono-topbar:not(.is-authed) .mono-topbar-actions {
    margin-inline-start: auto;
  }

  .mono-nip05-badge {
    font-size: 12px;
    font-weight: 600;
    color: var(--color-text-primary);
    background: var(--color-bg-primary);
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.28));
    border-radius: 999px;
    padding: 4px 11px;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mono-signer-tag {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--color-primary);
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.28));
    border-radius: 999px;
    padding: 3px 8px;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .mono-top-btn {
    appearance: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    color: var(--color-text-primary);
    background: var(--color-bg-primary);
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.3));
    border-radius: 8px;
    padding: 5px 11px;
    cursor: pointer;
    white-space: nowrap;
    transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
  }

  .mono-btn-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    line-height: 1;
  }

  @media (max-width: 720px) {
    .mono-topbar {
      padding: 8px 12px;
      gap: 8px;
    }

    .mono-brand {
      order: 1;
      flex: 1 1 auto;
      min-width: 0;
      gap: 7px;
    }

    .mono-brand-logo {
      height: 12px;
    }

    .mono-brand-pill {
      font-size: 10px;
      padding: 2px 7px;
    }

    .mono-topbar-actions {
      order: 2;
      gap: 6px;
      margin-inline-start: auto;
    }

    .mono-top-btn-iconable {
      width: 32px;
      height: 32px;
      padding: 0;
    }

    .mono-btn-label {
      display: none;
    }

    .mono-topbar-session {
      order: 3;
      flex: 1 0 100%;
      margin-inline-start: 0;
      justify-content: space-between;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid color-mix(in srgb, var(--color-input-border, rgba(128, 128, 128, 0.22)) 65%, transparent);
    }

    .mono-topbar-identity {
      flex: 1 1 auto;
      min-width: 0;
    }

    .mono-nip05-badge {
      max-width: none;
      flex: 0 1 auto;
      min-width: 0;
      padding: 3px 9px;
      font-size: 11.5px;
    }

    .mono-signer-tag {
      font-size: 10.5px;
      padding: 2px 7px;
    }

    .mono-topbar-session .mono-top-btn {
      flex-shrink: 0;
      padding: 4px 10px;
      font-size: 11.5px;
    }
  }

  @media (max-width: 360px) {
    .mono-brand-logo {
      height: 11px;
    }
  }

  .mono-top-btn:hover {
    border-color: var(--color-primary);
  }

  .mono-top-btn.is-warn {
    border-color: #f59e0b;
    color: #f59e0b;
  }

  .mono-top-btn-ghost {
    background: transparent;
    color: var(--color-text-secondary);
  }

  .mono-top-btn-ghost:hover {
    color: var(--color-text-primary);
  }

  .mono-auth-url {
    background: color-mix(in srgb, var(--color-primary) 12%, var(--color-bg-secondary));
    border-bottom: 1px solid var(--color-primary);
    color: var(--color-text-primary);
    font-size: 13px;
    padding: 9px 20px;
    text-align: center;
  }

  .mono-auth-url a {
    color: var(--color-primary);
    font-weight: 600;
    text-decoration: underline;
    margin-left: 6px;
  }

  .mono-body {
    flex: 1;
    width: 100%;
    max-width: 740px;
    margin: 0 auto;
    padding: 28px 16px 48px;
    box-sizing: border-box;
  }

  .mono-gate {
    max-width: 470px;
    margin: 24px auto 0;
    padding: 28px 26px;
    border-radius: 16px;
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.24));
    box-shadow: 0 18px 46px rgba(0, 0, 0, 0.2);
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  .mono-gate-head {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .mono-gate-eyebrow {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-primary);
  }

  .mono-gate-title {
    margin: 0;
    font-size: 22px;
    font-weight: 700;
    line-height: 1.2;
  }

  .mono-gate-sub {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }

  .mono-signin-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 4px;
    border-radius: 10px;
    background: var(--color-bg-primary);
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.22));
  }

  .mono-signin-tab {
    appearance: none;
    border: none;
    background: transparent;
    color: var(--color-text-secondary);
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    padding: 8px 10px;
    border-radius: 7px;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .mono-signin-tab.active {
    background: var(--color-bg-secondary);
    color: var(--color-text-primary);
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16);
  }

  .mono-signin-pane {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .mono-primary-btn {
    appearance: none;
    width: 100%;
    border: none;
    border-radius: 10px;
    padding: 11px 16px;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    color: #ffffff;
    background: var(--color-primary);
    cursor: pointer;
    transition: opacity 140ms ease, transform 120ms ease;
  }

  .mono-primary-btn:hover:not(:disabled) {
    opacity: 0.92;
  }

  .mono-primary-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .mono-inline-btn {
    width: auto;
    padding: 9px 14px;
    font-size: 13px;
    flex-shrink: 0;
  }

  .mono-full-btn {
    width: 100%;
    padding: 9px 12px;
    font-size: 13px;
  }

  .mono-gate-hint {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.45;
    color: var(--color-text-secondary);
  }

  .mono-field-label {
    display: block;
    font-size: 12px;
    font-weight: 600;
    color: var(--color-text-secondary);
    margin-bottom: 6px;
  }

  .mono-input-row {
    display: flex;
    gap: 8px;
  }

  .mono-input-row input,
  .mono-qr-uri-row input {
    flex: 1;
    min-width: 0;
    padding: 9px 11px;
    border-radius: 9px;
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.3));
    background: var(--color-bg-primary);
    color: var(--color-text-primary);
    font: inherit;
    font-size: 12.5px;
  }

  .mono-divider {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 11.5px;
    color: var(--color-text-secondary);
  }

  .mono-divider::before,
  .mono-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--color-input-border, rgba(128, 128, 128, 0.25));
  }

  .mono-qr-wrap {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 12px;
    border-radius: 12px;
    background: var(--color-bg-primary);
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.22));
  }

  .mono-qr-wrap canvas {
    border-radius: 8px;
    display: block;
  }

  .mono-qr-uri-row {
    display: flex;
    width: 100%;
    gap: 6px;
  }

  .mono-gate-status {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.45;
    padding: 9px 12px;
    border-radius: 9px;
    background: var(--color-bg-primary);
    border: 1px solid var(--color-input-border, rgba(128, 128, 128, 0.25));
    color: var(--color-text-secondary);
  }

  .mono-gate-status.is-err {
    border-color: rgba(239, 68, 68, 0.5);
    color: #ef4444;
  }

  .mono-gate-status.is-ok {
    border-color: rgba(34, 197, 94, 0.45);
    color: #22c55e;
  }

  .mono-composer-shell {
    width: 100%;
  }

  .mono-composer-mount {
    min-height: 440px;
  }

  .mono-mount-error {
    color: #ef4444;
    font-size: 13px;
    padding: 8px 4px;
  }

  .mono-closed-stage {
    max-width: 420px;
    margin: 96px auto 0;
    padding: 28px 24px;
    text-align: center;
    border-radius: 16px;
    background: var(--color-bg-secondary);
    border: 1px dashed var(--color-input-border, rgba(128, 128, 128, 0.3));
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .mono-closed-title {
    margin: 0;
    font-size: 17px;
    font-weight: 700;
    color: var(--color-text-primary);
  }

  .mono-closed-sub {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }

  :global(.mono-fab) {
    bottom: calc(1.25rem + env(safe-area-inset-bottom, 0px)) !important;
  }

  @media (max-width: 959px) {
    :global(.mono-fab--composer-open) {
      display: none !important;
    }
  }
</style>
