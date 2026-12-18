import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { SimplePool } from 'nostr-tools/pool';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44, nip57, utils } from 'nostr-tools';

export interface CharityProfile {
  pubkey: string;
  npub: string;
  name: string;
  about: string;
  profileUpdatedAt?: number;
  picture?: string;
  website?: string;
  lud16?: string;
  lud06?: string;
  profilePending?: boolean;
  profileUnavailable?: boolean;
  followers: number;
  followersLoaded?: boolean;
  activityLoaded?: boolean;
  flags: number;
  hidden: boolean;
  ratingAvg: number;
  ratingCount: number;
  zappedSats: number;
  charity: {
    shortDescription?: string;
    description?: string;
    country?: string;
    category?: string;
    donationMessage?: string;
    lightningAddress?: string;
    suggestedDonationsEnabled?: boolean;
    suggestedDonationAmounts?: number[];
    isVisible?: boolean;
  };
}

export interface CharityExtraFields {
  shortDescription?: string;
  description?: string;
  country?: string;
  category?: string;
  donationMessage?: string;
  lightningAddress?: string;
  suggestedDonationsEnabled?: boolean;
  suggestedDonationAmounts?: number[];
  isVisible?: boolean;
}

export const DEFAULT_SUGGESTED_DONATION_AMOUNTS = [10, 20, 50, 100] as const;

export function areValidSuggestedDonationAmounts(value: unknown): value is number[] {
  return Array.isArray(value)
    && value.length === 4
    && value.every((amount) => typeof amount === 'number'
      && Number.isFinite(amount)
      && amount >= 0.01
      && amount <= 1_000_000);
}

export function normalizeSuggestedDonationAmounts(value: unknown): number[] {
  if (!areValidSuggestedDonationAmounts(value)) return [...DEFAULT_SUGGESTED_DONATION_AMOUNTS];
  return value.map((amount) => Math.round(amount * 100) / 100);
}

export function normalizeSuggestedDonationsEnabled(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true;
}

export interface Kind0ProfileEdits {
  name?: string;
  about?: string;
  picture?: string;
  lud16?: string;
}

export interface BlossomUploadResult {
  url: string;
  sha256: string;
  size: number;
  type: string;
}

export interface CharityLoadResult {
  charities: CharityProfile[];
  fromCache: boolean;
}

export interface Nip57ZapReceipt {
  receiptId: string;
  zapRequestId?: string;
  donorPubkey: string;
  recipientPubkey: string;
  sats: number;
  createdAt: number;
  comment?: string;
}

export interface RecentRatingRecord {
  eventId: string;
  raterPubkey: string;
  recipientPubkey: string;
  rating: number;
  createdAt: number;
  note?: string;
}

export interface RecentFlagRecord {
  eventId: string;
  reporterPubkey: string;
  recipientPubkey: string;
  reason?: string;
  createdAt: number;
  note?: string;
}

export interface CharityFeedStatus {
  tone: 'relay' | 'cache' | 'success' | 'warning';
  label: string;
  text: string;
}

export function ensureEventPubkeyForNip07(event: any, getPublicKey: () => Promise<string>): Promise<any> {
  if (event?.pubkey) return Promise.resolve(event);
  return getPublicKey().then((pubkey) => ({ ...event, pubkey }));
}

export function buildKind0ProfileMetadata(existing: Record<string, any> = {}, edits: Kind0ProfileEdits): Record<string, any> {
  const next: Record<string, any> = { ...(existing || {}) };
  const setOrDelete = (key: string, value: string | undefined) => {
    const trimmed = (value || '').trim();
    if (trimmed) {
      next[key] = trimmed;
    } else {
      delete next[key];
    }
  };

  setOrDelete('name', edits.name);
  setOrDelete('display_name', edits.name);
  delete next['displayName'];
  delete next['username'];
  setOrDelete('about', edits.about);
  setOrDelete('picture', edits.picture);
  setOrDelete('lud16', edits.lud16);

  return next;
}

export function hasCharityProfileChanges(existing: CharityExtraFields = {}, next: CharityExtraFields = {}): boolean {
  const keys: (keyof CharityExtraFields)[] = [
    'description',
    'country',
    'category',
    'donationMessage',
    'suggestedDonationsEnabled',
    'suggestedDonationAmounts',
    'isVisible'
  ];
  const normalize = (value: any) => {
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) return JSON.stringify(value);
    return value;
  };
  return keys.some((key) => normalize(existing[key]) !== normalize(next[key]));
}

export function getNip46ProfilePermissions(): string {
  return [
    'sign_event:0',
    'sign_event:24242',
    'sign_event:30078',
    'sign_event:30079',
    'sign_event:1984',
    'sign_event:9734',
    'get_public_key'
  ].join(',');
}

export function buildNip46ConnectUrl(clientPubkey: string, relays: string[], secret: string, origin = 'https://proofofheart.org'): string {
  const url = new URL(`nostrconnect://${clientPubkey}`);
  for (const relay of relays) url.searchParams.append('relay', relay);
  url.searchParams.set('secret', secret);
  url.searchParams.set('perms', getNip46ProfilePermissions());
  url.searchParams.set('name', 'Proof of Heart');
  url.searchParams.set('url', origin);
  return url.toString();
}

export function mergeCharityProfiles(existing: CharityProfile[], incoming: CharityProfile[]): CharityProfile[] {
  const existingByPubkey = new Map(existing.map((charity) => [charity.pubkey, charity] as const));

  return incoming.map((fresh) => {
    const cached = existingByPubkey.get(fresh.pubkey);
    if (!cached) return fresh;

    const freshUpdatedAt = Number.isFinite(Number(fresh.profileUpdatedAt)) ? Number(fresh.profileUpdatedAt) : 0;
    const cachedUpdatedAt = Number.isFinite(Number(cached.profileUpdatedAt)) ? Number(cached.profileUpdatedAt) : 0;
    if (cachedUpdatedAt > 0 && freshUpdatedAt > 0 && freshUpdatedAt < cachedUpdatedAt) {
      return cached;
    }

    const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
    const freshNameIsFallback = fresh.name === abbreviatedNpub(fresh.npub);

    return {
      ...cached,
      ...fresh,
      name: hasText(fresh.name) && !freshNameIsFallback ? fresh.name : cached.name,
      about: hasText(fresh.about) ? fresh.about : cached.about,
      picture: hasText(fresh.picture) ? fresh.picture : cached.picture,
      website: hasText(fresh.website) ? fresh.website : cached.website,
      lud16: hasText(fresh.lud16) ? fresh.lud16 : cached.lud16,
      lud06: hasText(fresh.lud06) ? fresh.lud06 : cached.lud06,
      profilePending: fresh.profilePending,
      profileUnavailable: fresh.profileUnavailable,
      followers: fresh.followersLoaded ? fresh.followers : cached.followers,
      followersLoaded: fresh.followersLoaded || cached.followersLoaded,
      activityLoaded: fresh.activityLoaded || cached.activityLoaded,
      flags: fresh.activityLoaded && Number.isFinite(fresh.flags) ? fresh.flags : cached.flags,
      hidden: fresh.activityLoaded && typeof fresh.hidden === 'boolean' ? fresh.hidden : cached.hidden,
      ratingAvg: fresh.activityLoaded && Number.isFinite(fresh.ratingAvg) ? fresh.ratingAvg : cached.ratingAvg,
      ratingCount: fresh.activityLoaded && Number.isFinite(fresh.ratingCount) ? fresh.ratingCount : cached.ratingCount,
      zappedSats: fresh.activityLoaded && Number.isFinite(fresh.zappedSats) ? fresh.zappedSats : cached.zappedSats,
      charity: {
        ...cached.charity,
        ...fresh.charity,
        shortDescription: fresh.charity?.shortDescription ?? cached.charity.shortDescription,
        description: fresh.charity?.description ?? cached.charity.description,
        country: fresh.charity?.country ?? cached.charity.country,
        category: fresh.charity?.category ?? cached.charity.category,
        donationMessage: fresh.charity?.donationMessage ?? cached.charity.donationMessage,
        lightningAddress: fresh.charity?.lightningAddress ?? cached.charity.lightningAddress,
        suggestedDonationsEnabled: typeof fresh.charity?.suggestedDonationsEnabled === 'boolean'
          ? fresh.charity.suggestedDonationsEnabled
          : cached.charity.suggestedDonationsEnabled,
        suggestedDonationAmounts: fresh.charity?.suggestedDonationAmounts ?? cached.charity.suggestedDonationAmounts,
        isVisible: typeof fresh.charity?.isVisible === 'boolean' ? fresh.charity.isVisible : cached.charity.isVisible
      }
    };
  });
}

export function abbreviatedNpub(npub: string): string {
  const clean = (npub || '').trim();
  return clean.length > 15 ? `${clean.slice(0, 14)}…` : clean;
}

export function applyRecoveredKind0Metadata(
  charities: CharityProfile[],
  metadataByPubkey: Map<string, Record<string, any>>
): CharityProfile[] {
  return charities.map((charity) => {
    const metadata = metadataByPubkey.get(charity.pubkey);
    if (!metadata || !Object.keys(metadata).length) return charity;

    const resolvedName = [metadata['display_name'], metadata['displayName'], metadata['name'], metadata['username']]
      .find((value) => typeof value === 'string' && value.trim().length > 0);

    return {
      ...charity,
      name: resolvedName?.trim() || charity.name,
      about: typeof metadata['about'] === 'string' && metadata['about'].trim() ? metadata['about'] : charity.about,
      picture: typeof metadata['picture'] === 'string' && metadata['picture'].trim() ? metadata['picture'] : charity.picture,
      website: typeof metadata['website'] === 'string' && metadata['website'].trim() ? metadata['website'] : charity.website,
      lud16: typeof metadata['lud16'] === 'string' && metadata['lud16'].trim() ? metadata['lud16'] : charity.lud16,
      lud06: typeof metadata['lud06'] === 'string' && metadata['lud06'].trim() ? metadata['lud06'] : charity.lud06,
      profilePending: false,
      profileUnavailable: false
    };
  });
}

// Shared app rendezvous relays for Proof of Heart app-specific records.
// NIP-78/kind 30078 records are discovered from relays, not from the SEO JSON feed.
// New charity records are published to every relay here; reads fan out across all of them.
const PROD_RELAYS = [
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nostr.wine',
  'wss://relay.snort.social',
  'wss://nos.lol',
  'wss://nostr.mom',
  'wss://offchain.pub'
];

const TEST_RELAYS = [
  'ws://127.0.0.1:7777'
];

const RELAY_MODE_KEY = 'poh_relay_mode'; // auto | test | prod
const LAST_PUBKEY_KEY = 'poh_last_pubkey';
const ONBOARDED_PUBKEYS_KEY = 'poh_onboarded_pubkeys';
const PRIMAL_WS_URL = 'wss://cache2.primal.net/v1';
const FOLLOWERS_CACHE_KEY = 'poh_followers_cache_v1';
const FOLLOWERS_CACHE_TTL_MS = 10 * 60 * 1000;
const ACTIVITY_STATS_CACHE_KEY = 'poh_activity_stats_cache_v1';
const ACTIVITY_STATS_CACHE_TTL_MS = 10 * 60 * 1000;
const CHARITIES_CACHE_KEY = 'poh_charities_cache_v2';
const CHARITIES_CACHE_VERSION = 2;
const CHARITIES_CACHE_TTL_HOME_MS = 30 * 60 * 1000;
const CHARITIES_CACHE_TTL_DETAIL_MS = 10 * 60 * 1000;
const CHARITY_DETAIL_CACHE_PREFIX = 'poh_charity_detail_cache_v1:';
const NIP46_SESSION_KEY = 'poh_nip46_session_v1';
const NIP46_DEFAULT_RELAYS = ['wss://relay.nsec.app', 'wss://relay.primal.net', 'wss://relay.damus.io'];
const DEFAULT_BLOSSOM_SERVER = 'https://blossom.primal.net';

function isAndroidRuntime(): boolean {
  return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '');
}

interface Nip46Session {
  clientSecretKey: string;
  clientPubkey: string;
  relays: string[];
  secret: string;
  remotePubkey?: string;
  userPubkey?: string;
  createdAt: number;
}

interface CachedActivityStats {
  flags: number;
  hidden: boolean;
  ratingAvg: number;
  ratingCount: number;
  zappedSats: number;
  ts: number;
}

const KIND_CHARITY_PROFILE = 30078; // app-specific parameterized replaceable
const KIND_CHARITY_RATING = 30079; // app-specific parameterized replaceable
const KIND_RELAY_LIST_METADATA = 10002; // NIP-65 relay list metadata
const KIND_REPORT = 1984; // NIP-56 report
const FLAG_HIDE_THRESHOLD = 3;
const PROOF_OF_HEART_PUBKEY = '1839e595671de0af8cb8a217f2aa579bb84c14a5d6f50ac466ef78676ec94b2d';

function isProofOfHeartCharity(charity: CharityProfile): boolean {
  return charity?.pubkey === PROOF_OF_HEART_PUBKEY;
}

function compareCharityProfiles(a: CharityProfile, b: CharityProfile): number {
  const aProofOfHeart = isProofOfHeartCharity(a);
  const bProofOfHeart = isProofOfHeartCharity(b);
  if (aProofOfHeart !== bProofOfHeart) return aProofOfHeart ? 1 : -1;

  const aUpdatedAt = Number.isFinite(a.profileUpdatedAt) ? (a.profileUpdatedAt as number) : 0;
  const bUpdatedAt = Number.isFinite(b.profileUpdatedAt) ? (b.profileUpdatedAt as number) : 0;
  if (bUpdatedAt !== aUpdatedAt) return bUpdatedAt - aUpdatedAt;

  return 0;
}

export function sortCharityProfiles(charities: CharityProfile[]): CharityProfile[] {
  return [...charities].sort(compareCharityProfiles);
}

function tagValue(tags: any[] | undefined, name: string): string | undefined {
  const value = tags?.find((t: string[]) => t[0] === name)?.[1];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function msatTagToSats(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') return 0;
  const normalized = String(value).trim().toLowerCase().replace(/msats?$/, '');
  const amountMsat = Number(normalized);
  if (!Number.isFinite(amountMsat) || amountMsat <= 0) return 0;
  return Math.floor(amountMsat / 1000);
}

export function zapReceiptSats(event: any): number {
  // Standard NIP-57 receipts prove the paid amount through the BOLT11 invoice.
  // Treat receipt/request amount tags only as fallbacks because they can represent
  // intent metadata rather than the actual settled invoice amount.
  const bolt11 = tagValue(event?.tags, 'bolt11');
  if (bolt11) {
    try {
      const sats = Number(nip57.getSatoshisAmountFromBolt11(bolt11));
      if (Number.isFinite(sats) && sats > 0) return Math.floor(sats);
    } catch {
      // fall back to amount tags below
    }
  }

  const receiptAmountSats = msatTagToSats(tagValue(event?.tags, 'amount'));
  if (receiptAmountSats > 0) return receiptAmountSats;

  const description = tagValue(event?.tags, 'description');
  if (description) {
    try {
      const zapRequest = JSON.parse(description);
      const requestAmountSats = msatTagToSats(tagValue(zapRequest?.tags, 'amount'));
      if (requestAmountSats > 0) return requestAmountSats;
    } catch {
      // ignore malformed zap descriptions
    }
  }

  return 0;
}

export function parseNip57ZapReceipt(event: any): Nip57ZapReceipt | null {
  if (!event || event.kind !== 9735) return null;

  const recipientPubkey = event.tags?.find((t: string[]) => t[0] === 'p')?.[1];
  if (!recipientPubkey) return null;

  const sats = zapReceiptSats(event);
  if (!sats || sats <= 0) return null;

  const description = event.tags?.find((t: string[]) => t[0] === 'description')?.[1];
  let zapRequest: any;
  if (typeof description === 'string' && description) {
    try {
      zapRequest = JSON.parse(description);
    } catch {
      zapRequest = undefined;
    }
  }

  const donorPubkey = typeof zapRequest?.pubkey === 'string' && zapRequest.pubkey
    ? zapRequest.pubkey
    : event.pubkey;
  if (!donorPubkey) return null;

  const comment = typeof zapRequest?.content === 'string' ? zapRequest.content.trim() : '';

  return {
    receiptId: event.id || '',
    zapRequestId: zapRequest?.id,
    donorPubkey,
    recipientPubkey,
    sats,
    createdAt: Number(event.created_at) || 0,
    comment: comment || undefined
  };
}

export function totalZapSatsByRecipient(zapReceipts: any[], recipients: string[]): Map<string, number> {
  const recipientSet = new Set(recipients);
  const zapMap = new Map<string, number>();
  const seen = new Set<string>();

  for (const ev of zapReceipts || []) {
    const p = ev?.tags?.find((t: string[]) => t[0] === 'p' && recipientSet.has(t[1]))?.[1];
    if (!p) continue;

    const id = typeof ev?.id === 'string' && ev.id ? ev.id : undefined;
    const dedupeKey = id || `${p}:${ev?.created_at || ''}:${tagValue(ev?.tags, 'bolt11') || tagValue(ev?.tags, 'amount') || tagValue(ev?.tags, 'description') || ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const sats = zapReceiptSats(ev);
    if (!sats || sats <= 0) continue;
    zapMap.set(p, (zapMap.get(p) || 0) + sats);
  }

  return zapMap;
}

export function ratingStatsByRecipient(ratingEvents: any[], recipients: string[]): Map<string, { total: number; count: number }> {
  const recipientSet = new Set(recipients);
  const latestByRaterAndRecipient = new Map<string, any>();

  for (const ev of ratingEvents || []) {
    const p = ev?.tags?.find((t: string[]) => t[0] === 'p' && recipientSet.has(t[1]))?.[1];
    if (!p || !ev?.pubkey) continue;
    const key = `${ev.pubkey}:${p}`;
    const prev = latestByRaterAndRecipient.get(key);
    if (!prev || (ev.created_at || 0) > (prev.created_at || 0)) {
      latestByRaterAndRecipient.set(key, ev);
    }
  }

  const ratingMap = new Map<string, { total: number; count: number }>();
  for (const ev of latestByRaterAndRecipient.values()) {
    const p = ev.tags?.find((t: string[]) => t[0] === 'p')?.[1];
    if (!p) continue;
    const stateTag = ev.tags?.find((t: string[]) => t[0] === 'rating_state')?.[1];
    if (stateTag === '0') continue;
    const r = Number(ev.tags?.find((t: string[]) => t[0] === 'rating')?.[1]);
    if (!Number.isFinite(r) || r < 1 || r > 5) continue;
    const current = ratingMap.get(p) ?? { total: 0, count: 0 };
    current.total += r;
    current.count += 1;
    ratingMap.set(p, current);
  }

  return ratingMap;
}

@Injectable({ providedIn: 'root' })
export class NostrService {
  private pool = new SimplePool();
  private charityRefreshInFlight?: Promise<CharityProfile[]>;
  private charityFeedStatusSubject = new BehaviorSubject<CharityFeedStatus | null>(null);
  readonly charityFeedStatus$ = this.charityFeedStatusSubject.asObservable();

  setCharityFeedStatus(tone: CharityFeedStatus['tone'], text: string): void {
    const label = tone === 'cache' ? 'Cache' : tone === 'success' ? 'Live' : tone === 'warning' ? 'Relay issue' : 'Loading';
    this.charityFeedStatusSubject.next({ tone, label, text });
  }

  clearCharityFeedStatus(): void {
    this.charityFeedStatusSubject.next(null);
  }

  private async withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      promise
        .then((value) => {
          clearTimeout(timer);
          resolve(value);
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  async hasSigner(): Promise<boolean> {
    return typeof window !== 'undefined' && (!!window.nostr || this.hasNip46Session());
  }

  hasNip07Signer(): boolean {
    return typeof window !== 'undefined' && !!window.nostr;
  }

  hasNip46Session(): boolean {
    return typeof window !== 'undefined' && !!this.readNip46Session()?.remotePubkey;
  }

  private readNip46Session(): Nip46Session | null {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(NIP46_SESSION_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed?.clientSecretKey || !parsed?.clientPubkey || !Array.isArray(parsed?.relays)) return null;
      return parsed as Nip46Session;
    } catch {
      return null;
    }
  }

  private writeNip46Session(session: Nip46Session): void {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(NIP46_SESSION_KEY, JSON.stringify(session));
  }

  clearNip46Session(): void {
    if (typeof window === 'undefined') return;
    window.localStorage.removeItem(NIP46_SESSION_KEY);
  }

  startNip46Pairing(): { url: string; clientPubkey: string; relays: string[] } {
    const existing = this.readNip46Session();
    const clientSecret = existing?.clientSecretKey
      ? utils.hexToBytes(existing.clientSecretKey)
      : generateSecretKey();
    const clientSecretKey = utils.bytesToHex(clientSecret);
    const clientPubkey = getPublicKey(clientSecret);
    const relays = this.uniqueRelays(existing?.relays?.length ? existing.relays : NIP46_DEFAULT_RELAYS);
    const secret = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const session: Nip46Session = { clientSecretKey, clientPubkey, relays, secret, createdAt: Date.now() };
    this.writeNip46Session(session);

    const url = buildNip46ConnectUrl(clientPubkey, relays, secret, typeof window !== 'undefined' ? window.location.origin : 'https://proofofheart.org');
    return { url, clientPubkey, relays };
  }

  getCurrentNip46ConnectUrl(): string {
    const session = this.readNip46Session();
    if (!session?.clientPubkey || !session?.relays?.length || !session?.secret) return '';
    return buildNip46ConnectUrl(session.clientPubkey, session.relays, session.secret, typeof window !== 'undefined' ? window.location.origin : 'https://proofofheart.org');
  }

  async isNip46SessionResponsive(timeoutMs = 1_500): Promise<boolean> {
    if (!this.hasNip46Session()) return false;
    try {
      const userPubkey = await this.nip46Request('get_public_key', [], timeoutMs);
      if (userPubkey && typeof window !== 'undefined') window.localStorage.setItem(LAST_PUBKEY_KEY, userPubkey);
      return !!userPubkey;
    } catch {
      return false;
    }
  }

  async waitForNip46Pairing(timeoutMs = 120_000): Promise<{ pubkey: string; npub: string }> {
    const session = this.readNip46Session();
    if (!session) throw new Error('No NIP-46 pairing request is active.');
    const clientSecret = utils.hexToBytes(session.clientSecretKey);
    const startedAt = Math.floor(Date.now() / 1000) - 5;

    const remotePubkey = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.close('timeout');
        reject(new Error('Remote signer pairing timed out. Open your signer and approve the Proof of Heart connection.'));
      }, timeoutMs);

      const sub = this.pool.subscribeMany(session.relays, {
        kinds: [24133],
        '#p': [session.clientPubkey],
        since: startedAt,
        limit: 50
      }, {
        onevent: (event: any) => {
          try {
            const conversationKey = nip44.v2.utils.getConversationKey(clientSecret, event.pubkey);
            const message = JSON.parse(nip44.v2.decrypt(event.content, conversationKey));
            if (message?.result !== session.secret) return;
            clearTimeout(timer);
            sub.close('paired');
            resolve(event.pubkey);
          } catch {
            // Ignore non-matching or undecryptable NIP-46 traffic.
          }
        }
      } as any);
    });

    const paired: Nip46Session = { ...session, remotePubkey };
    this.writeNip46Session(paired);
    const userPubkey = await this.nip46Request('get_public_key', [], 60_000, paired);
    const finalSession = { ...paired, userPubkey };
    this.writeNip46Session(finalSession);
    if (typeof window !== 'undefined') window.localStorage.setItem(LAST_PUBKEY_KEY, userPubkey);
    return { pubkey: userPubkey, npub: nip19.npubEncode(userPubkey) };
  }

  private async nip46Request(method: string, params: string[], timeoutMs = 60_000, sessionArg?: Nip46Session): Promise<string> {
    const session = sessionArg || this.readNip46Session();
    if (!session?.remotePubkey) throw new Error('No NIP-46 remote signer is paired yet.');
    const remotePubkey = session.remotePubkey;
    const clientSecret = utils.hexToBytes(session.clientSecretKey);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const conversationKey = nip44.v2.utils.getConversationKey(clientSecret, remotePubkey);
    const content = nip44.v2.encrypt(JSON.stringify({ id, method, params }), conversationKey);
    const requestEvent = finalizeEvent({
      kind: 24133,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', remotePubkey]],
      content
    }, clientSecret);

    const responsePromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.close('timeout');
        reject(new Error(`Remote signer ${method} timed out.`));
      }, timeoutMs);

      const sub = this.pool.subscribeMany(session.relays, {
        kinds: [24133],
        authors: [remotePubkey],
        '#p': [session.clientPubkey],
        since: Math.floor(Date.now() / 1000) - 5,
        limit: 50
      }, {
        onevent: (event: any) => {
          try {
            const payload = JSON.parse(nip44.v2.decrypt(event.content, conversationKey));
            if (payload?.id !== id) return;
            if (payload?.result === 'auth_url' && payload?.error) {
              window.open(payload.error, '_blank', 'noopener');
              return;
            }
            clearTimeout(timer);
            sub.close('response');
            if (payload?.error) reject(new Error(payload.error));
            else resolve(String(payload?.result || ''));
          } catch {
            // Ignore non-matching traffic.
          }
        }
      } as any);
    });

    const publishResults = await Promise.allSettled(this.pool.publish(session.relays, requestEvent as any));
    if (!publishResults.some((result) => result.status === 'fulfilled')) {
      throw new Error('Could not publish request to remote signer relays.');
    }
    return responsePromise;
  }

  async signEventWithAvailableSigner(event: any, timeoutMs = 60_000): Promise<any> {
    if (typeof window !== 'undefined' && window.nostr) {
      const eventWithPubkey = await ensureEventPubkeyForNip07(event, () => this.withTimeout(window.nostr!.getPublicKey(), timeoutMs, 'Signer pubkey'));
      const signed = await this.withTimeout(window.nostr.signEvent(eventWithPubkey), timeoutMs, 'Signer response');
      this.rememberSignedEventPubkey(signed);
      return signed;
    }

    const result = await this.nip46Request('sign_event', [JSON.stringify(event)], timeoutMs);
    try {
      const signed = JSON.parse(result);
      this.rememberSignedEventPubkey(signed);
      return signed;
    } catch {
      throw new Error('Remote signer returned an invalid signed event.');
    }
  }

  async signEventForImmediateNip07Action(event: any, timeoutMs = 60_000): Promise<any> {
    if (typeof window !== 'undefined' && window.nostr) {
      const signed = await this.withTimeout(window.nostr.signEvent(event), timeoutMs, 'Signer response');
      this.rememberSignedEventPubkey(signed);
      return signed;
    }

    return this.signEventWithAvailableSigner(event, timeoutMs);
  }

  private rememberSignedEventPubkey(signed: any): void {
    if (typeof window === 'undefined' || !signed?.pubkey) return;
    window.localStorage.setItem(LAST_PUBKEY_KEY, signed.pubkey);
  }

  getRelayMode(): 'auto' | 'test' | 'prod' {
    if (typeof window === 'undefined') return 'prod';
    const saved = window.localStorage.getItem(RELAY_MODE_KEY);
    if (saved === 'test' || saved === 'prod' || saved === 'auto') return saved;
    return 'auto';
  }

  setRelayMode(mode: 'auto' | 'test' | 'prod') {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(RELAY_MODE_KEY, mode);
  }

  private isLocalhostRuntime(): boolean {
    if (typeof window === 'undefined') return false;
    const host = window.location.hostname;
    return host === 'localhost' || host === '127.0.0.1';
  }

  /**
   * App relay selection (kind 30078/30079 etc.)
   */
  getActiveRelays(): string[] {
    const mode = this.getRelayMode();
    if (mode === 'test') return TEST_RELAYS;
    if (mode === 'prod') return PROD_RELAYS;

    // auto mode defaults to production relays.
    // Use explicit "test" mode when running a local relay on 127.0.0.1:7777.
    return PROD_RELAYS;
  }

  private async publishToAnyRelay(relays: string[], signed: any, label = 'Relay publish acknowledgement'): Promise<void> {
    try {
      await this.withTimeout(Promise.any(this.pool.publish(relays, signed as any)), 15_000, label);
    } catch (e: any) {
      throw new Error(`Signed event, but no relay acknowledged it within 15 seconds. ${e?.message || ''}`.trim());
    }
  }

  /**
   * Writes follow the selected relay mode, including the localhost toggle.
   */
  private getWriteRelays(): string[] {
    return this.getActiveRelays();
  }

  /**
   * kind:0 metadata source: on localhost we still read from prod relays
   * so names/pictures/about resolve from real profiles.
   */
  private getKind0ReadRelays(): string[] {
    if (this.isLocalhostRuntime()) return PROD_RELAYS;
    return this.getActiveRelays();
  }

  private uniqueRelays(relays: string[]): string[] {
    return [...new Set(relays.filter((relay) => typeof relay === 'string' && relay.startsWith('ws')))];
  }

  private async loadAuthorWriteRelays(pubkey: string): Promise<string[]> {
    if (!pubkey) return [];
    const events = await this.pool.querySync(PROD_RELAYS, {
      kinds: [KIND_RELAY_LIST_METADATA],
      authors: [pubkey],
      limit: 20
    });

    const latest = [...events].sort((a: any, b: any) => (b.created_at || 0) - (a.created_at || 0))[0] as any;
    if (!latest?.tags) return [];

    return this.uniqueRelays(
      latest.tags
        .filter((tag: string[]) => tag[0] === 'r' && (!tag[2] || tag[2] === 'write'))
        .map((tag: string[]) => tag[1])
    );
  }

  private async getAuthorAwareRelays(pubkey: string): Promise<string[]> {
    try {
      return this.uniqueRelays([...this.getActiveRelays(), ...(await this.loadAuthorWriteRelays(pubkey))]);
    } catch {
      return this.getActiveRelays();
    }
  }

  async loadNip57ZapReceiptsForCharity(pubkey: string, limit = 12, since?: number): Promise<Nip57ZapReceipt[]> {
    if (!pubkey) return [];

    const filter: any = {
      kinds: [9735],
      '#p': [pubkey],
      limit
    };
    if (Number.isFinite(since) && (since as number) > 0) filter.since = since;

    const events = await this.pool.querySync(this.getActiveRelays(), filter);

    const byId = new Map<string, Nip57ZapReceipt>();
    for (const receipt of (events as any[])
      .map(parseNip57ZapReceipt)
      .filter((receipt): receipt is Nip57ZapReceipt => !!receipt && receipt.recipientPubkey === pubkey)) {
      byId.set(receipt.receiptId || `${receipt.donorPubkey}:${receipt.createdAt}:${receipt.sats}`, receipt);
    }

    return [...byId.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  async loadTotalNip57ZapSatsForCharity(pubkey: string, limit = 10_000): Promise<number> {
    if (!pubkey) return 0;

    const events = await this.pool.querySync(this.getActiveRelays(), {
      kinds: [9735],
      '#p': [pubkey],
      limit
    });

    const zappedSats = totalZapSatsByRecipient(events as any[], [pubkey]).get(pubkey) || 0;
    this.cacheCharityActivityStats(pubkey, { zappedSats });
    return zappedSats;
  }

  async loadRecentRatingsForCharity(pubkey: string, limit = 12): Promise<RecentRatingRecord[]> {
    if (!pubkey) return [];
    const events = await this.pool.querySync(this.getActiveRelays(), {
      kinds: [KIND_CHARITY_RATING],
      '#p': [pubkey],
      limit: Math.max(limit * 5, 50)
    });

    const latestByRater = new Map<string, any>();
    for (const ev of events as any[]) {
      const p = ev.tags?.find((t: string[]) => t[0] === 'p')?.[1];
      if (p !== pubkey || !ev.pubkey) continue;
      const prev = latestByRater.get(ev.pubkey);
      if (!prev || (ev.created_at || 0) > (prev.created_at || 0)) latestByRater.set(ev.pubkey, ev);
    }

    return [...latestByRater.values()]
      .map((ev: any): RecentRatingRecord | null => {
        const stateTag = ev.tags?.find((t: string[]) => t[0] === 'rating_state')?.[1];
        if (stateTag === '0') return null;
        const rating = Number(ev.tags?.find((t: string[]) => t[0] === 'rating')?.[1]);
        if (!Number.isFinite(rating) || rating < 1 || rating > 5) return null;
        return {
          eventId: ev.id || `${ev.pubkey}:${ev.created_at}`,
          raterPubkey: ev.pubkey,
          recipientPubkey: pubkey,
          rating: Math.max(1, Math.min(5, Math.round(rating))),
          createdAt: Number(ev.created_at) || 0,
          note: typeof ev.content === 'string' && ev.content.trim() ? ev.content.trim() : undefined
        };
      })
      .filter((record): record is RecentRatingRecord => !!record)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  async loadRecentFlagsForCharity(pubkey: string, limit = 12): Promise<RecentFlagRecord[]> {
    if (!pubkey) return [];
    const events = await this.pool.querySync(this.getActiveRelays(), {
      kinds: [KIND_REPORT],
      '#p': [pubkey],
      limit: Math.max(limit * 5, 50)
    });

    const latestByReporter = new Map<string, any>();
    for (const ev of events as any[]) {
      const p = ev.tags?.find((t: string[]) => t[0] === 'p')?.[1];
      if (p !== pubkey || !ev.pubkey) continue;
      const prev = latestByReporter.get(ev.pubkey);
      if (!prev || (ev.created_at || 0) > (prev.created_at || 0)) latestByReporter.set(ev.pubkey, ev);
    }

    return [...latestByReporter.values()]
      .map((ev: any): RecentFlagRecord | null => {
        const stateTag = ev.tags?.find((t: string[]) => t[0] === 'report_state')?.[1];
        if (stateTag === '0') return null;
        const pTag = ev.tags?.find((t: string[]) => t[0] === 'p' && t[1] === pubkey);
        return {
          eventId: ev.id || `${ev.pubkey}:${ev.created_at}`,
          reporterPubkey: ev.pubkey,
          recipientPubkey: pubkey,
          reason: pTag?.[2],
          createdAt: Number(ev.created_at) || 0,
          note: typeof ev.content === 'string' && ev.content.trim() ? ev.content.trim() : undefined
        };
      })
      .filter((record): record is RecentFlagRecord => !!record)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  async waitForNip57ZapReceipt(options: {
    charityPubkey: string;
    donorPubkey: string;
    amountSats: number;
    since: number;
    zapRequestId?: string;
    timeoutMs?: number;
  }): Promise<Nip57ZapReceipt | null> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const startedAt = Date.now();
    const toleranceSats = Math.max(1, Math.floor(options.amountSats * 0.01));

    while (Date.now() - startedAt < timeoutMs) {
      const receipts = await this.loadNip57ZapReceiptsForCharity(options.charityPubkey, 100, options.since);
      const match = receipts.find((receipt) => {
        if (options.zapRequestId && receipt.zapRequestId === options.zapRequestId) return true;
        const amountMatches = Math.abs(receipt.sats - options.amountSats) <= toleranceSats;
        return receipt.donorPubkey === options.donorPubkey
          && receipt.createdAt >= options.since
          && amountMatches;
      });
      if (match) return match;

      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }

    return null;
  }

  async connectSigner(): Promise<{ pubkey: string; npub: string }> {
    if (window.nostr) {
      const pubkey = await window.nostr.getPublicKey();
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(LAST_PUBKEY_KEY, pubkey);
      }
      const npub = nip19.npubEncode(pubkey);
      return { pubkey, npub };
    }

    const session = this.readNip46Session();
    if (session?.userPubkey) {
      if (typeof window !== 'undefined') window.localStorage.setItem(LAST_PUBKEY_KEY, session.userPubkey);
      return { pubkey: session.userPubkey, npub: nip19.npubEncode(session.userPubkey) };
    }

    throw new Error('No Nostr signer found. Use a browser extension or pair a NIP-46 remote signer.');
  }

  private mergeKind0Events(events: any[]): Record<string, any> {
    const sorted = [...events].sort((a: any, b: any) => (b.created_at || 0) - (a.created_at || 0));
    const merged: Record<string, any> = {};
    const nameKeys = ['name', 'display_name', 'displayName', 'username'];
    const detailKeys = ['about', 'picture', 'website', 'lud16', 'lud06'];
    let newestValidProfileSeen = false;

    for (const event of sorted) {
      const parsed = this.safeJson(event.content || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const data = parsed as Record<string, unknown>;

      if (!newestValidProfileSeen) {
        newestValidProfileSeen = true;
        for (const key of nameKeys) {
          const value = data[key];
          if (typeof value === 'string' && value.trim()) merged[key] = value.trim();
        }
      }

      for (const key of detailKeys) {
        const value = data[key];
        if ((merged[key] === undefined || merged[key] === null || merged[key] === '') && typeof value === 'string' && value.trim()) {
          merged[key] = value.trim();
        }
      }
    }

    return merged;
  }

  async loadKind0Profile(pubkey: string): Promise<Record<string, any>> {
    const relays = this.getKind0ReadRelays();
    const events = await this.pool.querySync(relays, {
      kinds: [0],
      authors: [pubkey],
      limit: 20
    });

    return this.mergeKind0Events(events as any[]);
  }

  async loadKind0Profiles(pubkeys: string[], abort: AbortSignal): Promise<Map<string, Record<string, any>>> {
    const authors = [...new Set(pubkeys.filter((pubkey) => /^[0-9a-f]{64}$/i.test(pubkey)))];
    if (!authors.length || abort.aborted) return new Map();

    const events = await new Promise<any[]>((resolve) => {
      const received: any[] = [];
      const requestAbort = new AbortController();
      let settled = false;
      let subscription: { close: (reason?: string) => void | Promise<void> } | undefined;
      let hardTimeout: ReturnType<typeof setTimeout> | undefined;

      const finish = async (reason = 'profile recovery complete') => {
        if (settled) return;
        settled = true;
        if (hardTimeout) clearTimeout(hardTimeout);
        abort.removeEventListener('abort', handleExternalAbort);
        requestAbort.abort();
        try {
          await Promise.resolve(subscription?.close(reason));
        } catch {
          // Aborted relay connections can reject while closing; the round is still finished.
        } finally {
          resolve(received);
        }
      };
      const handleExternalAbort = () => { void finish('profile recovery aborted'); };

      abort.addEventListener('abort', handleExternalAbort, { once: true });
      subscription = this.pool.subscribeMany(this.getKind0ReadRelays(), {
        kinds: [0],
        authors,
        limit: Math.max(authors.length * 2, 100)
      }, {
        abort: requestAbort.signal,
        maxWait: 2500,
        onevent: (event) => received.push(event),
        oneose: () => { void finish(); },
        onclose: () => { void finish(); }
      });
      if (settled) {
        void Promise.resolve(subscription.close('profile recovery already complete'));
      } else {
        hardTimeout = setTimeout(() => { void finish('profile recovery timed out'); }, 3500);
      }
      if (abort.aborted) handleExternalAbort();
    });

    const byAuthor = new Map<string, any[]>();
    for (const event of events) {
      const authorEvents = byAuthor.get(event.pubkey) ?? [];
      authorEvents.push(event);
      byAuthor.set(event.pubkey, authorEvents);
    }

    const metadata = new Map<string, Record<string, any>>();
    for (const [pubkey, authorEvents] of byAuthor.entries()) {
      const merged = this.mergeKind0Events(authorEvents);
      if (Object.keys(merged).length) metadata.set(pubkey, merged);
    }
    return metadata;
  }

  async publishKind0Profile(existing: Record<string, any>, edits: Kind0ProfileEdits): Promise<{ id: string; metadata: Record<string, any> }> {
    const localPubkey = typeof window !== 'undefined'
      ? (window.localStorage.getItem(LAST_PUBKEY_KEY) || undefined)
      : undefined;
    const metadata = buildKind0ProfileMetadata(existing, edits);
    const event = {
      kind: 0,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: JSON.stringify(metadata),
      ...(localPubkey ? { pubkey: localPubkey } : {})
    };

    let signed: any;
    try {
      signed = await this.signEventWithAvailableSigner(event, 60_000);
    } catch (e: any) {
      throw new Error(`Signer could not sign Nostr profile event. ${e?.message || ''}`.trim());
    }

    const relays = this.uniqueRelays([...this.getKind0ReadRelays(), ...(await this.loadAuthorWriteRelays(signed.pubkey).catch(() => []))]);
    const publishResults = await this.withTimeout(
      Promise.allSettled(this.pool.publish(relays, signed as any)),
      15_000,
      'Relay publish acknowledgements'
    );
    const acceptedRelays = publishResults
      .map((result, index) => result.status === 'fulfilled' ? relays[index] : null)
      .filter((relay): relay is string => !!relay);

    if (!acceptedRelays.length) {
      throw new Error('Signed Nostr profile event, but no relay accepted it. Try another relay/signer and retry.');
    }

    return { id: signed.id, metadata };
  }

  async uploadProfileImageToBlossom(file: File, server = DEFAULT_BLOSSOM_SERVER): Promise<BlossomUploadResult> {
    if (!file.type.startsWith('image/')) throw new Error('Please choose an image file.');
    if (file.size > 2 * 1024 * 1024) throw new Error('Logo image is too large. Please use an image under 2 MB.');

    const normalizedServer = server.replace(/\/+$/, '');
    const blossomHost = new URL(normalizedServer).hostname.toLowerCase();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sha256 = await this.sha256Hex(bytes);
    const expiration = Math.floor(Date.now() / 1000) + 10 * 60;
    const authEvent = {
      kind: 24242,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['t', 'upload'],
        ['expiration', String(expiration)],
        ['server', blossomHost],
        ['x', sha256]
      ],
      content: 'Upload charity profile image'
    };

    const signedAuth = await this.signEventWithAvailableSigner(authEvent, 60_000);
    const authHeader = `Nostr ${this.base64Encode(JSON.stringify(signedAuth))}`;
    const response = await this.withTimeout(fetch(`${normalizedServer}/upload`, {
      method: 'PUT',
      headers: {
        Authorization: authHeader,
        'Content-Type': file.type || 'application/octet-stream',
        'X-SHA-256': sha256
      },
      body: bytes
    }), 60_000, 'Image upload');

    if (!response.ok) {
      throw new Error(response.headers.get('X-Reason') || `Image upload failed (${response.status}).`);
    }

    let descriptor: any = {};
    try {
      descriptor = await response.json();
    } catch {
      descriptor = {};
    }

    return {
      url: typeof descriptor?.url === 'string' && descriptor.url ? descriptor.url : `${normalizedServer}/${sha256}${this.fileExtensionForMime(file.type)}`,
      sha256: typeof descriptor?.sha256 === 'string' ? descriptor.sha256 : sha256,
      size: Number(descriptor?.size) || file.size,
      type: typeof descriptor?.type === 'string' ? descriptor.type : file.type
    };
  }

  private async sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  private base64Encode(value: string): string {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    bytes.forEach((byte) => binary += String.fromCharCode(byte));
    return btoa(binary);
  }

  private fileExtensionForMime(type: string): string {
    if (type === 'image/png') return '.png';
    if (type === 'image/jpeg') return '.jpg';
    if (type === 'image/webp') return '.webp';
    if (type === 'image/gif') return '.gif';
    if (type === 'image/svg+xml') return '.svg';
    return '';
  }

  async getCurrentPubkey(): Promise<string> {
    // IMPORTANT: do not call window.nostr.getPublicKey() here.
    // Some signers show a permission/sign-in prompt when accessed,
    // and this method is used during route navigation.
    if (typeof window !== 'undefined') {
      return window.localStorage.getItem(LAST_PUBKEY_KEY) || '';
    }

    return '';
  }

  hasLocalOnboarding(pubkey: string): boolean {
    if (typeof window === 'undefined' || !pubkey) return false;
    try {
      const raw = window.localStorage.getItem(ONBOARDED_PUBKEYS_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) && arr.includes(pubkey);
    } catch {
      return false;
    }
  }

  markLocalOnboarding(pubkey: string): void {
    if (typeof window === 'undefined' || !pubkey) return;
    try {
      const raw = window.localStorage.getItem(ONBOARDED_PUBKEYS_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      const next = Array.isArray(arr) ? arr.filter((v: any) => typeof v === 'string') : [];
      if (!next.includes(pubkey)) next.push(pubkey);
      window.localStorage.setItem(ONBOARDED_PUBKEYS_KEY, JSON.stringify(next));
    } catch {
      window.localStorage.setItem(ONBOARDED_PUBKEYS_KEY, JSON.stringify([pubkey]));
    }
  }

  disconnectCurrentSession(pubkey: string): void {
    if (typeof window === 'undefined') return;

    try {
      const raw = window.localStorage.getItem(ONBOARDED_PUBKEYS_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      const next = Array.isArray(arr)
        ? arr.filter((v: any) => typeof v === 'string' && v !== pubkey)
        : [];
      window.localStorage.setItem(ONBOARDED_PUBKEYS_KEY, JSON.stringify(next));
    } catch {
      window.localStorage.setItem(ONBOARDED_PUBKEYS_KEY, JSON.stringify([]));
    }

    const lastPubkey = window.localStorage.getItem(LAST_PUBKEY_KEY);
    if (!pubkey || lastPubkey === pubkey) {
      window.localStorage.removeItem(LAST_PUBKEY_KEY);
    }
  }

  async publishCharityProfile(fields: CharityExtraFields): Promise<string> {
    const appRelays = this.getWriteRelays();

    const localPubkey = typeof window !== 'undefined'
      ? (window.localStorage.getItem(LAST_PUBKEY_KEY) || undefined)
      : undefined;

    const event = {
      kind: KIND_CHARITY_PROFILE,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', 'proofofheart-charity-profile-v1']],
      content: JSON.stringify(fields),
      ...(localPubkey ? { pubkey: localPubkey } : {})
    };

    console.info('[PoH] publishCharityProfile:start', {
      appRelays,
      event,
      userActivationActive: (navigator as any)?.userActivation?.isActive ?? null
    });

    let signed: any;
    try {
      signed = await this.signEventWithAvailableSigner(event, 60_000);
      console.info('[PoH] publishCharityProfile:signed', { id: signed?.id, pubkey: signed?.pubkey });
    } catch (e: any) {
      console.error('[PoH] publishCharityProfile:sign-failed', e);
      throw new Error(`Signer could not sign charity profile event. ${e?.message || ''}`.trim());
    }

    // NIP-65: when we know the author, also publish to the author's advertised write relays.
    // The app relays remain the rendezvous set used for directory discovery.
    const relays = this.uniqueRelays([...appRelays, ...(await this.loadAuthorWriteRelays(signed.pubkey).catch(() => []))]);

    const requiredReplicas = Math.min(3, relays.length);
    let acceptedRelays: string[] = [];
    try {
      const publishResults = await this.withTimeout(
        Promise.allSettled(this.pool.publish(relays, signed as any)),
        15_000,
        'Relay publish acknowledgements'
      );
      acceptedRelays = publishResults
        .map((result, index) => result.status === 'fulfilled' ? relays[index] : null)
        .filter((relay): relay is string => !!relay);

      if (acceptedRelays.length < requiredReplicas) {
        throw new Error(`Only ${acceptedRelays.length} of ${requiredReplicas} independent relays acknowledged the profile event.`);
      }

      console.info('[PoH] publishCharityProfile:publish-accepted', {
        id: signed.id,
        requiredReplicas,
        acceptedRelays,
        rejectedRelays: relays.filter((relay) => !acceptedRelays.includes(relay))
      });
    } catch (e: any) {
      console.error('[PoH] publishCharityProfile:publish-failed', e);
      throw new Error(`Signed profile event, but fewer than ${requiredReplicas} independent relays acknowledged it. Please retry; the profile was not reported as durably saved.`);
    }

    // A relay acknowledgement alone does not prove retention. Verify that the exact
    // signed event can be read back from the same independent replicas.
    const verifyStart = Date.now();
    while (Date.now() - verifyStart < 10_000) {
      const readBack = await Promise.allSettled(acceptedRelays.map(async (relay) => {
        const found = await this.pool.querySync([relay], {
          ids: [signed.id],
          kinds: [KIND_CHARITY_PROFILE],
          authors: [signed.pubkey],
          '#d': ['proofofheart-charity-profile-v1'],
          limit: 1
        });
        return (found as any[]).some((event) => event?.id === signed.id) ? relay : null;
      }));
      const verifiedRelays = readBack
        .map((result) => result.status === 'fulfilled' ? result.value : null)
        .filter((relay): relay is string => !!relay);

      if (verifiedRelays.length >= requiredReplicas) {
        console.info('[PoH] publishCharityProfile:verified', { id: signed.id, requiredReplicas, verifiedRelays });
        return signed.id;
      }

      await new Promise(resolve => setTimeout(resolve, 700));
    }

    console.error('[PoH] publishCharityProfile:not-visible-after-timeout', { id: signed.id, acceptedRelays, requiredReplicas });
    throw new Error(`Profile event was acknowledged, but could not be read back from ${requiredReplicas} independent relays. Please retry; it was not reported as durably saved.`);
  }

  async loadOwnCharityProfile(pubkey: string): Promise<CharityExtraFields | null> {
    // Profile editor load should not block on NIP-65 author relay discovery.
    // The app-defined charity profile is published to the active app relays, so query those directly.
    const events = await this.pool.querySync(this.getActiveRelays(), {
      kinds: [KIND_CHARITY_PROFILE],
      authors: [pubkey],
      '#d': ['proofofheart-charity-profile-v1'],
      limit: 20
    });

    if (!events.length) return null;

    const latest = [...events].sort((a: any, b: any) => (b.created_at || 0) - (a.created_at || 0))[0] as any;
    const fields = this.safeJson(latest.content || '{}') as CharityExtraFields;
    return {
      ...fields,
      suggestedDonationsEnabled: normalizeSuggestedDonationsEnabled(fields?.suggestedDonationsEnabled),
      suggestedDonationAmounts: normalizeSuggestedDonationAmounts(fields?.suggestedDonationAmounts)
    };
  }

  async ensureCharityProfile(pubkey: string): Promise<void> {
    const relays = await this.getAuthorAwareRelays(pubkey);
    const existing = await this.pool.querySync(relays, {
      kinds: [KIND_CHARITY_PROFILE],
      authors: [pubkey],
      '#d': ['proofofheart-charity-profile-v1'],
      limit: 1
    });

    if (existing.length > 0) return;

    await this.publishCharityProfile({
      shortDescription: '',
      description: '',
      country: '',
      category: '',
      donationMessage: '',
      lightningAddress: '',
      suggestedDonationsEnabled: true,
      suggestedDonationAmounts: [...DEFAULT_SUGGESTED_DONATION_AMOUNTS],
      isVisible: true
    });
  }

  async publishRating(targetPubkey: string, rating: number, note = ''): Promise<string> {
    const relays = this.getWriteRelays();
    const cleanRating = Math.max(1, Math.min(5, Math.round(rating)));

    const event = {
      kind: KIND_CHARITY_RATING,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['p', targetPubkey],
        ['d', `rating:${targetPubkey}`],
        ['rating_state', '1'],
        ['rating', String(cleanRating)]
      ],
      content: note
    };

    const signed = await this.signEventForImmediateNip07Action(event);
    await this.publishToAnyRelay(relays, signed, 'Rating relay acknowledgement');
    return signed.id;
  }

  async publishRemoveRating(targetPubkey: string): Promise<string> {
    const relays = this.getWriteRelays();

    const event = {
      kind: KIND_CHARITY_RATING,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['p', targetPubkey],
        ['d', `rating:${targetPubkey}`],
        ['rating_state', '0']
      ],
      content: 'Rating removed'
    };

    const signed = await this.signEventForImmediateNip07Action(event);
    await this.publishToAnyRelay(relays, signed, 'Rating removal relay acknowledgement');
    return signed.id;
  }

  async loadUserRating(targetPubkey: string, raterPubkey: string): Promise<number | null> {
    if (!targetPubkey || !raterPubkey) return null;
    const relays = this.getActiveRelays();
    const ratings = await this.pool.querySync(relays, {
      kinds: [KIND_CHARITY_RATING],
      authors: [raterPubkey],
      '#p': [targetPubkey],
      limit: 200
    });

    const latest = [...ratings]
      .sort((a: any, b: any) => (b.created_at || 0) - (a.created_at || 0))[0] as any;

    if (!latest) return null;
    const stateTag = latest.tags?.find((t: string[]) => t[0] === 'rating_state')?.[1];
    if (stateTag === '0') return null;
    const r = Number(latest.tags?.find((t: string[]) => t[0] === 'rating')?.[1]);
    if (!Number.isFinite(r) || r < 1 || r > 5) return null;
    return Math.max(1, Math.min(5, Math.round(r)));
  }

  async publishReport(targetPubkey: string, reason: 'spam' | 'impersonation' | 'scam', note = ''): Promise<string> {
    const relays = this.getWriteRelays();

    const event = {
      kind: KIND_REPORT,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['p', targetPubkey, reason],
        ['d', `report:${targetPubkey}`],
        ['report_state', '1']
      ],
      content: note || `Report reason: ${reason}`
    };

    const signed = await this.signEventForImmediateNip07Action(event);
    await this.publishToAnyRelay(relays, signed, 'Flag relay acknowledgement');
    return signed.id;
  }

  async publishUnreport(targetPubkey: string): Promise<string> {
    const relays = this.getWriteRelays();

    const event = {
      kind: KIND_REPORT,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['p', targetPubkey],
        ['d', `report:${targetPubkey}`],
        ['report_state', '0']
      ],
      content: 'Report withdrawn'
    };

    const signed = await this.signEventForImmediateNip07Action(event);
    await this.publishToAnyRelay(relays, signed, 'Flag removal relay acknowledgement');
    return signed.id;
  }

  async hasUserFlagged(targetPubkey: string, reporterPubkey: string): Promise<boolean> {
    if (!targetPubkey || !reporterPubkey) return false;
    const relays = this.getActiveRelays();
    const reports = await this.pool.querySync(relays, {
      kinds: [KIND_REPORT],
      authors: [reporterPubkey],
      '#p': [targetPubkey],
      limit: 200
    });

    const latest = [...reports]
      .sort((a: any, b: any) => (b.created_at || 0) - (a.created_at || 0))[0] as any;

    if (!latest) return false;

    const stateTag = latest.tags?.find((t: string[]) => t[0] === 'report_state')?.[1];
    if (stateTag === '0') return false;
    if (stateTag === '1') return true;

    return true;
  }

  private readFollowerCache(): Record<string, { value: number; ts: number }> {
    if (typeof window === 'undefined') return {};
    try {
      const raw = window.localStorage.getItem(FOLLOWERS_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object') return {};
      return parsed;
    } catch {
      return {};
    }
  }

  private writeFollowerCache(cache: Record<string, { value: number; ts: number }>): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(FOLLOWERS_CACHE_KEY, JSON.stringify(cache));
    } catch {
      // ignore quota / storage errors
    }
  }

  private readCachedFollowerCounts(pubkeys: string[], maxAgeMs = FOLLOWERS_CACHE_TTL_MS): Map<string, number> {
    const now = Date.now();
    const cache = this.readFollowerCache();
    const result = new Map<string, number>();

    for (const pubkey of pubkeys) {
      const cached = cache[pubkey];
      if (cached && Number.isFinite(cached.value) && (now - cached.ts) < maxAgeMs) {
        result.set(pubkey, Math.max(0, Math.floor(cached.value)));
      }
    }

    return result;
  }

  private hydrateCachedFollowerCounts(charities: CharityProfile[], persist = false): CharityProfile[] {
    if (typeof window === 'undefined' || !charities.length) return charities;

    const followerCounts = this.readCachedFollowerCounts(charities.map((charity) => charity.pubkey));
    if (!followerCounts.size) return charities;

    let changed = false;
    const hydrated = charities.map((charity) => {
      const cachedFollowers = followerCounts.get(charity.pubkey);
      if (cachedFollowers === undefined) return charity;
      changed = true;
      return { ...charity, followers: cachedFollowers, followersLoaded: true };
    });

    if (changed && persist) {
      this.writeCharityCache(hydrated);
    }

    return hydrated;
  }

  private readActivityStatsCache(): Record<string, CachedActivityStats> {
    if (typeof window === 'undefined') return {};
    try {
      const raw = window.localStorage.getItem(ACTIVITY_STATS_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object') return {};
      return parsed;
    } catch {
      return {};
    }
  }

  private writeActivityStatsCache(cache: Record<string, CachedActivityStats>): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(ACTIVITY_STATS_CACHE_KEY, JSON.stringify(cache));
    } catch {
      // ignore quota / storage errors
    }
  }

  private isFreshActivityStats(stats: CachedActivityStats | undefined, now = Date.now()): stats is CachedActivityStats {
    return !!stats
      && Number.isFinite(stats.ts)
      && (now - stats.ts) < ACTIVITY_STATS_CACHE_TTL_MS
      && Number.isFinite(stats.flags)
      && Number.isFinite(stats.ratingAvg)
      && Number.isFinite(stats.ratingCount)
      && Number.isFinite(stats.zappedSats);
  }

  private normalizeActivityStats(stats: Partial<CachedActivityStats>): CachedActivityStats {
    const flags = Math.max(0, Math.floor(Number(stats.flags) || 0));
    const ratingCount = Math.max(0, Math.floor(Number(stats.ratingCount) || 0));
    const ratingAvg = ratingCount ? Math.max(0, Math.min(5, Number(stats.ratingAvg) || 0)) : 0;
    const zappedSats = Math.max(0, Math.floor(Number(stats.zappedSats) || 0));
    return {
      flags,
      hidden: typeof stats.hidden === 'boolean' ? stats.hidden : flags >= FLAG_HIDE_THRESHOLD,
      ratingAvg,
      ratingCount,
      zappedSats,
      ts: Number.isFinite(stats.ts) ? Number(stats.ts) : Date.now()
    };
  }

  private readCachedActivityStats(pubkeys: string[], maxAgeMs = ACTIVITY_STATS_CACHE_TTL_MS): Map<string, CachedActivityStats> {
    const now = Date.now();
    const cache = this.readActivityStatsCache();
    const result = new Map<string, CachedActivityStats>();

    for (const pubkey of pubkeys) {
      const cached = cache[pubkey];
      if (this.isFreshActivityStats(cached, now) && (now - cached.ts) < maxAgeMs) {
        result.set(pubkey, this.normalizeActivityStats(cached));
      }
    }

    return result;
  }

  private hydrateCachedActivityStats(charities: CharityProfile[], persist = false): CharityProfile[] {
    if (typeof window === 'undefined' || !charities.length) return charities;

    const activityStats = this.readCachedActivityStats(charities.map((charity) => charity.pubkey));
    if (!activityStats.size) return charities;

    let changed = false;
    const hydrated = charities.map((charity) => {
      const cached = activityStats.get(charity.pubkey);
      if (!cached) return charity;
      changed = true;
      return {
        ...charity,
        activityLoaded: true,
        flags: cached.flags,
        hidden: cached.hidden,
        ratingAvg: cached.ratingAvg,
        ratingCount: cached.ratingCount,
        zappedSats: cached.zappedSats
      };
    });

    if (changed && persist) {
      this.writeCharityCache(hydrated);
    }

    return hydrated;
  }

  cacheCharityActivityStats(pubkey: string, stats: Partial<Omit<CachedActivityStats, 'ts'>>): void {
    if (typeof window === 'undefined' || !pubkey) return;
    const cache = this.readActivityStatsCache();
    const previous = this.isFreshActivityStats(cache[pubkey]) ? cache[pubkey] : undefined;
    const normalized = this.normalizeActivityStats({
      flags: previous?.flags ?? 0,
      ...(previous ? { hidden: previous.hidden } : {}),
      ratingAvg: previous?.ratingAvg ?? 0,
      ratingCount: previous?.ratingCount ?? 0,
      zappedSats: previous?.zappedSats ?? 0,
      ...stats,
      ts: Date.now()
    });
    cache[pubkey] = normalized;
    this.writeActivityStatsCache(cache);

    const cachedCharity = this.readStoredCharityCache(500).find((charity) => charity.pubkey === pubkey);
    if (cachedCharity) {
      this.writeCharityCache([{
        ...cachedCharity,
        activityLoaded: true,
        flags: normalized.flags,
        hidden: normalized.hidden,
        ratingAvg: normalized.ratingAvg,
        ratingCount: normalized.ratingCount,
        zappedSats: normalized.zappedSats
      }], 'upsert');
    }
  }

  private cacheCharityActivityStatsFromProfiles(charities: CharityProfile[]): void {
    if (typeof window === 'undefined' || !charities.length) return;
    const cache = this.readActivityStatsCache();
    const now = Date.now();
    for (const charity of charities) {
      if (!charity?.pubkey || !charity.activityLoaded) continue;
      cache[charity.pubkey] = this.normalizeActivityStats({
        flags: charity.flags,
        hidden: charity.hidden,
        ratingAvg: charity.ratingAvg,
        ratingCount: charity.ratingCount,
        zappedSats: charity.zappedSats,
        ts: now
      });
    }
    this.writeActivityStatsCache(cache);
  }

  private readCharityCache(limit = 100, maxAgeMs = CHARITIES_CACHE_TTL_HOME_MS): CharityProfile[] {
    if (typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem(CHARITIES_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (parsed?.v !== CHARITIES_CACHE_VERSION) {
        window.localStorage.removeItem(CHARITIES_CACHE_KEY);
        return [];
      }
      const ts = Number(parsed?.ts);
      if (!Number.isFinite(ts) || Date.now() - ts > maxAgeMs) {
        window.localStorage.removeItem(CHARITIES_CACHE_KEY);
        return [];
      }
      const records = Array.isArray(parsed?.charities) ? parsed.charities : [];
      const charities = records
        .map((record: any) => this.coerceCachedCharity(record))
        .filter((value: CharityProfile | null): value is CharityProfile => !!value)
        .slice(0, limit);
      return sortCharityProfiles(this.hydrateCachedActivityStats(this.hydrateCachedFollowerCounts(charities, true), true));
    } catch {
      try {
        window.localStorage.removeItem(CHARITIES_CACHE_KEY);
      } catch {
        // ignore storage errors
      }
      return [];
    }
  }

  private readStoredCharityCache(limit = 100): CharityProfile[] {
    if (typeof window === 'undefined') return [];
    try {
      const raw = window.localStorage.getItem(CHARITIES_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (parsed?.v !== CHARITIES_CACHE_VERSION) return [];
      const records = Array.isArray(parsed?.charities) ? parsed.charities : [];
      return records
        .map((record: any) => this.coerceCachedCharity(record))
        .filter((value: CharityProfile | null): value is CharityProfile => !!value)
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  private writeCharityCache(charities: CharityProfile[], mode: 'replace' | 'upsert' = 'replace'): void {
    if (typeof window === 'undefined') return;
    try {
      const stored = this.readStoredCharityCache(Math.max(charities.length, 100));
      const mergedIncoming = mergeCharityProfiles(stored, charities);
      const merged = mode === 'upsert'
        ? sortCharityProfiles([
          ...mergedIncoming,
          ...stored.filter((cached) => !charities.some((incoming) => incoming.pubkey === cached.pubkey))
        ])
        : sortCharityProfiles(mergedIncoming);
      const payload = { v: CHARITIES_CACHE_VERSION, ts: Date.now(), charities: merged };
      window.localStorage.setItem(CHARITIES_CACHE_KEY, JSON.stringify(payload));
    } catch {
      // ignore quota / storage errors
    }
  }

  private async refreshCharityCache(limit = 100): Promise<void> {
    const appRelays = this.getActiveRelays();
    const kind0Relays = this.getKind0ReadRelays();
    const relayMode = this.getRelayMode();

    const charityEvents = await this.pool.querySync(appRelays, {
      kinds: [KIND_CHARITY_PROFILE],
      '#d': ['proofofheart-charity-profile-v1'],
      limit: Math.max(limit * 2, limit + 50)
    });

    const pubkeys = [...new Set(charityEvents.map((e: any) => e.pubkey))];
    if (!pubkeys.length) {
      if (relayMode === 'test') {
        this.writeCharityCache([]);
      }
      return;
    }

    const cachedFollowerCounts = this.readCachedFollowerCounts(pubkeys);
    const cachedActivityStats = this.readCachedActivityStats(pubkeys);

    const profileEvents = await this.pool.querySync(kind0Relays, {
      kinds: [0],
      authors: pubkeys,
      limit: Math.max(limit * 2, pubkeys.length * 2, 100)
    });

    const metadataByPubkey = new Map<string, any>();
    const profileEventsByPubkey = new Map<string, any[]>();
    for (const ev of profileEvents as any[]) {
      const key = ev.pubkey;
      const arr = profileEventsByPubkey.get(key) ?? [];
      arr.push(ev);
      profileEventsByPubkey.set(key, arr);
    }

    for (const [pubkey, events] of profileEventsByPubkey.entries()) {
      const sorted = [...events].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
      const merged: any = {};
      for (const ev of sorted) {
        const data = this.safeJson(ev.content || '{}');
        for (const key of ['name', 'display_name', 'displayName', 'username', 'about', 'picture', 'website', 'lud16', 'lud06']) {
          const value = data[key];
          if ((merged[key] === undefined || merged[key] === null || merged[key] === '') && typeof value === 'string' && value.trim()) {
            merged[key] = value.trim();
          }
        }
      }
      if (Object.keys(merged).length) metadataByPubkey.set(pubkey, merged);
    }

    const latestCharity = new Map<string, any>();
    for (const ev of charityEvents) {
      const prev = latestCharity.get((ev as any).pubkey);
      if (!prev || (ev as any).created_at > prev.created_at) latestCharity.set((ev as any).pubkey, ev);
    }

    const charities: CharityProfile[] = [];
    for (const [pubkey, charityEvent] of latestCharity.entries()) {
      const metadata = metadataByPubkey.get(pubkey) || {};
      const extra = this.safeJson(charityEvent.content) as CharityExtraFields;

      const resolvedName = [
        metadata?.display_name,
        metadata?.displayName,
        metadata?.name,
        metadata?.username
      ].find((v: any) => typeof v === 'string' && v.trim().length > 0);
      const cachedActivity = cachedActivityStats.get(pubkey);

      charities.push({
        pubkey,
        npub: nip19.npubEncode(pubkey),
        name: resolvedName?.trim() || abbreviatedNpub(nip19.npubEncode(pubkey)),
        about: metadata?.about || '',
        picture: metadata?.picture,
        website: metadata?.website,
        lud16: metadata?.lud16,
        lud06: metadata?.lud06,
        profilePending: !metadataByPubkey.has(pubkey),
        profileUnavailable: false,
        followers: cachedFollowerCounts.get(pubkey) ?? 0,
        followersLoaded: cachedFollowerCounts.has(pubkey),
        activityLoaded: !!cachedActivity,
        flags: cachedActivity?.flags ?? 0,
        hidden: cachedActivity?.hidden ?? false,
        ratingAvg: cachedActivity?.ratingAvg ?? 0,
        ratingCount: cachedActivity?.ratingCount ?? 0,
        zappedSats: cachedActivity?.zappedSats ?? 0,
        profileUpdatedAt: Number((charityEvent as any).created_at) || 0,
        charity: {
          shortDescription: extra?.shortDescription,
          description: extra?.description,
          country: extra?.country,
          category: extra?.category,
          donationMessage: extra?.donationMessage,
          lightningAddress: extra?.lightningAddress,
          suggestedDonationsEnabled: normalizeSuggestedDonationsEnabled(extra?.suggestedDonationsEnabled),
          suggestedDonationAmounts: normalizeSuggestedDonationAmounts(extra?.suggestedDonationAmounts),
          isVisible: extra?.isVisible ?? true,

        }
      });
    }

    this.writeCharityCache(sortCharityProfiles(charities));
  }

  private charityDetailCacheKey(pubkey: string): string {
    return `${CHARITY_DETAIL_CACHE_PREFIX}${pubkey}`;
  }

  cacheCharityDetail(charity: CharityProfile): void {
    if (typeof window === 'undefined' || !charity?.pubkey) return;
    try {
      if (charity.activityLoaded) {
        this.cacheCharityActivityStats(charity.pubkey, {
          flags: charity.flags,
          hidden: charity.hidden,
          ratingAvg: charity.ratingAvg,
          ratingCount: charity.ratingCount,
          zappedSats: charity.zappedSats
        });
      }
      const payload = { v: CHARITIES_CACHE_VERSION, ts: Date.now(), charity };
      window.localStorage.setItem(this.charityDetailCacheKey(charity.pubkey), JSON.stringify(payload));
    } catch {
      // ignore quota / storage errors
    }
  }

  cacheRecoveredCharityProfiles(charities: CharityProfile[]): void {
    if (!charities.length) return;
    this.writeCharityCache(charities, 'upsert');
  }

  getCachedEditableCharityProfile(pubkey: string): { fields: CharityExtraFields; kind0: Record<string, any> } | null {
    const cached =
      this.readCharityDetailCache(pubkey, Number.POSITIVE_INFINITY) ||
      this.readStoredCharityCache(500).find((charity) => charity.pubkey === pubkey) ||
      null;
    if (!cached) return null;

    return {
      fields: { ...(cached.charity || {}) },
      kind0: {
        name: cached.name || '',
        display_name: cached.name || '',
        about: cached.about || '',
        picture: cached.picture || '',
        lud16: cached.lud16 || cached.lud06 || ''
      }
    };
  }

  refreshCharityProfileCache(pubkey: string, fields: CharityExtraFields, kind0Metadata?: Record<string, any>): CharityProfile | null {
    if (typeof window === 'undefined' || !pubkey) return null;

    const current =
      this.readCharityDetailCache(pubkey, CHARITIES_CACHE_TTL_DETAIL_MS) ||
      this.readStoredCharityCache(500).find((charity) => charity.pubkey === pubkey) ||
      null;
    if (!current) return null;

    const kind0Name = (kind0Metadata?.['display_name'] || kind0Metadata?.['displayName'] || kind0Metadata?.['name'] || kind0Metadata?.['username'] || '').trim();
    const kind0About = (kind0Metadata?.['about'] || '').trim();
    const kind0Picture = (kind0Metadata?.['picture'] || '').trim();
    const kind0Lud16 = (kind0Metadata?.['lud16'] || '').trim();

    const updated: CharityProfile = {
      ...current,
      ...(kind0Name ? { name: kind0Name } : {}),
      ...(kind0About ? { about: kind0About } : {}),
      ...(kind0Picture ? { picture: kind0Picture } : {}),
      ...(kind0Metadata ? { lud16: kind0Lud16 || undefined } : {}),
      profileUpdatedAt: Math.max(Number(current.profileUpdatedAt) || 0, Math.floor(Date.now() / 1000)),
      charity: {
        ...current.charity,
        shortDescription: fields.shortDescription ?? current.charity.shortDescription,
        description: fields.description ?? current.charity.description,
        country: fields.country ?? current.charity.country,
        category: fields.category ?? current.charity.category,
        donationMessage: fields.donationMessage ?? current.charity.donationMessage,
        lightningAddress: fields.lightningAddress ?? current.charity.lightningAddress,
        suggestedDonationsEnabled: typeof fields.suggestedDonationsEnabled === 'boolean'
          ? fields.suggestedDonationsEnabled
          : current.charity.suggestedDonationsEnabled,
        suggestedDonationAmounts: fields.suggestedDonationAmounts
          ? normalizeSuggestedDonationAmounts(fields.suggestedDonationAmounts)
          : current.charity.suggestedDonationAmounts,
        isVisible: typeof fields.isVisible === 'boolean' ? fields.isVisible : current.charity.isVisible
      }
    };

    this.cacheCharityDetail(updated);
    this.writeCharityCache([updated], 'upsert');
    return updated;
  }

  readCharityDetailCache(pubkey: string, maxAgeMs = CHARITIES_CACHE_TTL_DETAIL_MS): CharityProfile | null {
    if (typeof window === 'undefined' || !pubkey) return null;
    try {
      const raw = window.localStorage.getItem(this.charityDetailCacheKey(pubkey));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed?.v !== CHARITIES_CACHE_VERSION) {
        window.localStorage.removeItem(this.charityDetailCacheKey(pubkey));
        return null;
      }
      const ts = Number(parsed?.ts);
      if (!Number.isFinite(ts) || Date.now() - ts > maxAgeMs) {
        window.localStorage.removeItem(this.charityDetailCacheKey(pubkey));
        return null;
      }
      const charity = this.coerceCachedCharity(parsed?.charity);
      if (!charity) return null;
      const hydratedFollowers = this.readCachedFollowerCounts([pubkey]).get(pubkey);
      const hydratedActivity = this.readCachedActivityStats([pubkey]).get(pubkey);
      const updated: CharityProfile = {
        ...charity,
        ...(hydratedFollowers !== undefined ? { followers: hydratedFollowers, followersLoaded: true } : {}),
        ...(hydratedActivity ? {
          activityLoaded: true,
          flags: hydratedActivity.flags,
          hidden: hydratedActivity.hidden,
          ratingAvg: hydratedActivity.ratingAvg,
          ratingCount: hydratedActivity.ratingCount,
          zappedSats: hydratedActivity.zappedSats
        } : {})
      };
      if (updated.followers === charity.followers
        && updated.followersLoaded === charity.followersLoaded
        && updated.activityLoaded === charity.activityLoaded
        && updated.flags === charity.flags
        && updated.hidden === charity.hidden
        && updated.ratingAvg === charity.ratingAvg
        && updated.ratingCount === charity.ratingCount
        && updated.zappedSats === charity.zappedSats) {
        return charity;
      }

      this.cacheCharityDetail(updated);
      return updated;
    } catch {
      try {
        window.localStorage.removeItem(this.charityDetailCacheKey(pubkey));
      } catch {
        // ignore
      }
      return null;
    }
  }

  readCachedCharity(pubkey: string, maxAgeMs = CHARITIES_CACHE_TTL_DETAIL_MS): CharityProfile | null {
    const detailCached = this.readCharityDetailCache(pubkey, maxAgeMs);
    if (detailCached) return detailCached;

    try {
      // The homepage list cache is intentionally longer-lived than the detail cache,
      // so detail pages can still render instantly even when only the list cache exists.
      const listCached = this.readCharityCache(500, CHARITIES_CACHE_TTL_HOME_MS);
      return listCached.find((charity) => charity.pubkey === pubkey) ?? null;
    } catch {
      return null;
    }
  }

  private coerceCachedCharity(record: any): CharityProfile | null {
    if (!record || typeof record !== 'object') return null;
    if (typeof record.pubkey !== 'string' || typeof record.npub !== 'string' || typeof record.name !== 'string') return null;

    const followers = Number(record.followers);
    const followersLoaded = typeof record.followersLoaded === 'boolean'
      ? record.followersLoaded
      : Number.isFinite(followers);
    const legacyFallbackName = record.name === `Charity ${abbreviatedNpub(record.npub)}`;

    return {
      pubkey: record.pubkey,
      npub: record.npub,
      name: legacyFallbackName ? abbreviatedNpub(record.npub) : record.name,
      about: typeof record.about === 'string' ? record.about : '',
      picture: typeof record.picture === 'string' ? record.picture : undefined,
      website: typeof record.website === 'string' ? record.website : undefined,
      lud16: typeof record.lud16 === 'string' ? record.lud16 : undefined,
      lud06: typeof record.lud06 === 'string' ? record.lud06 : undefined,
      profilePending: record.profilePending === true || (record.profilePending !== false && legacyFallbackName),
      profileUnavailable: false,
      followers: Number.isFinite(followers) ? Math.max(0, Math.floor(followers)) : 0,
      followersLoaded,
      activityLoaded: typeof record.activityLoaded === 'boolean'
        ? record.activityLoaded
        : Number.isFinite(Number(record.flags)) || Number.isFinite(Number(record.ratingCount)) || Number.isFinite(Number(record.zappedSats)),
      flags: Number.isFinite(Number(record.flags)) ? Number(record.flags) : 0,
      hidden: Boolean(record.hidden),
      ratingAvg: Number.isFinite(Number(record.ratingAvg)) ? Number(record.ratingAvg) : 0,
      ratingCount: Number.isFinite(Number(record.ratingCount)) ? Number(record.ratingCount) : 0,
      zappedSats: Number.isFinite(Number(record.zappedSats)) ? Number(record.zappedSats) : 0,
      profileUpdatedAt: Number.isFinite(Number(record.profileUpdatedAt)) ? Number(record.profileUpdatedAt) : undefined,
      charity: {
        shortDescription: typeof record.charity?.shortDescription === 'string' ? record.charity.shortDescription : undefined,
        description: typeof record.charity?.description === 'string' ? record.charity.description : undefined,
        country: typeof record.charity?.country === 'string' ? record.charity.country : undefined,
        category: typeof record.charity?.category === 'string' ? record.charity.category : undefined,
        donationMessage: typeof record.charity?.donationMessage === 'string' ? record.charity.donationMessage : undefined,
        lightningAddress: typeof record.charity?.lightningAddress === 'string' ? record.charity.lightningAddress : undefined,
        suggestedDonationsEnabled: normalizeSuggestedDonationsEnabled(record.charity?.suggestedDonationsEnabled),
        suggestedDonationAmounts: normalizeSuggestedDonationAmounts(record.charity?.suggestedDonationAmounts),
        isVisible: typeof record.charity?.isVisible === 'boolean' ? record.charity.isVisible : undefined
      }
    };
  }


  private extractFollowersCount(payload: any): number | null {
    if (!payload || typeof payload !== 'object') return null;

    const candidates = [
      payload?.followers_count,
      payload?.followersCount,
      payload?.user?.followers_count,
      payload?.user?.followersCount,
      payload?.profile?.followers_count,
      payload?.profile?.followersCount,
      payload?.stats?.followers_count,
      payload?.stats?.followersCount
    ];

    for (const value of candidates) {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }

    if (typeof payload.content === 'string') {
      const nested = this.safeJson(payload.content);
      const nestedCount = this.extractFollowersCount(nested);
      if (nestedCount !== null) return nestedCount;
    }

    return null;
  }

  private async queryPrimalFollowerCount(pubkey: string, timeoutMs = 2_500): Promise<number | null> {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return null;

    return new Promise<number | null>((resolve) => {
      let settled = false;
      let ws: WebSocket | null = null;

      const finish = (value: number | null) => {
        if (settled) return;
        settled = true;
        try {
          ws?.close();
        } catch {
          // ignore
        }
        resolve(value);
      };

      const timer = setTimeout(() => finish(null), timeoutMs);

      try {
        ws = new WebSocket(PRIMAL_WS_URL);
      } catch {
        clearTimeout(timer);
        finish(null);
        return;
      }

      ws.onopen = () => {
        try {
          const req = ['REQ', `poh-profile-${pubkey.slice(0, 12)}-${Date.now()}`, {
            cache: ['user_profile', { pubkey }]
          }];
          ws?.send(JSON.stringify(req));
        } catch {
          clearTimeout(timer);
          finish(null);
        }
      };

      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data));
          if (Array.isArray(parsed)) {
            const type = parsed[0];
            if (type === 'EVENT' && parsed.length >= 3) {
              const count = this.extractFollowersCount(parsed[2]);
              if (count !== null) {
                clearTimeout(timer);
                finish(count);
                return;
              }
            }
            if (type === 'EOSE') {
              clearTimeout(timer);
              finish(null);
              return;
            }
          }

          const count = this.extractFollowersCount(parsed);
          if (count !== null) {
            clearTimeout(timer);
            finish(count);
          }
        } catch {
          // ignore parse failures and keep listening until timeout/eose
        }
      };

      ws.onerror = () => {
        clearTimeout(timer);
        finish(null);
      };

      ws.onclose = () => {
        if (!settled) {
          clearTimeout(timer);
          finish(null);
        }
      };
    });
  }

  private async loadStableFollowerCounts(pubkeys: string[], relayFollowerMap: Map<string, Set<string>>): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const now = Date.now();
    const cache = this.readFollowerCache();

    const staleOrMissing: string[] = [];
    for (const pubkey of pubkeys) {
      const cached = cache[pubkey];
      if (cached && Number.isFinite(cached.value) && (now - cached.ts) < FOLLOWERS_CACHE_TTL_MS) {
        result.set(pubkey, Math.max(0, Math.floor(cached.value)));
      } else {
        staleOrMissing.push(pubkey);
      }
    }

    if (!staleOrMissing.length) return result;

    // Query follower counts concurrently instead of serially.
    // Serial primal queries can make first-load charity rendering very slow.
    const CONCURRENCY = 12;
    const queue = [...staleOrMissing];

    const worker = async () => {
      while (queue.length > 0) {
        const pubkey = queue.shift();
        if (!pubkey) return;

        const primalCount = await this.queryPrimalFollowerCount(pubkey);
        if (primalCount !== null) {
          result.set(pubkey, primalCount);
          cache[pubkey] = { value: primalCount, ts: now };
          continue;
        }

        const fallback = relayFollowerMap.get(pubkey)?.size;
        if (typeof fallback === 'number' && fallback >= 0) {
          result.set(pubkey, fallback);
          continue;
        }

        const previous = cache[pubkey];
        if (!result.has(pubkey) && previous && Number.isFinite(previous.value)) {
          result.set(pubkey, Math.max(0, Math.floor(previous.value)));
        }
      }
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, staleOrMissing.length) }, () => worker());
    await Promise.all(workers);

    this.writeFollowerCache(cache);
    return result;
  }

  async loadCharitiesFast(limit = 100, cacheMaxAgeMs = CHARITIES_CACHE_TTL_HOME_MS): Promise<CharityLoadResult> {
    const cached = this.readCharityCache(limit, cacheMaxAgeMs);
    if (cached.length) {
      void this.refreshCharityCache(limit).catch((e) => console.warn('Background charity cache refresh failed', e));
      return { charities: cached, fromCache: true };
    }

    const appRelays = this.getActiveRelays();
    const kind0Relays = this.getKind0ReadRelays();

    const charityEvents = await this.pool.querySync(appRelays, {
      kinds: [KIND_CHARITY_PROFILE],
      '#d': ['proofofheart-charity-profile-v1'],
      limit: Math.max(limit * 2, limit + 50)
    });

    const pubkeys = [...new Set(charityEvents.map((e: any) => e.pubkey))];
    if (!pubkeys.length) {
      return { charities: [], fromCache: false };
    }

    const cachedFollowerCounts = this.readCachedFollowerCounts(pubkeys);
    const cachedActivityStats = this.readCachedActivityStats(pubkeys);

    const profileEvents = await this.pool.querySync(kind0Relays, {
      kinds: [0],
      authors: pubkeys,
      limit: Math.max(limit * 2, pubkeys.length * 2, 100)
    });

    const metadataByPubkey = new Map<string, any>();
    const profileEventsByPubkey = new Map<string, any[]>();
    for (const ev of profileEvents as any[]) {
      const key = ev.pubkey;
      const arr = profileEventsByPubkey.get(key) ?? [];
      arr.push(ev);
      profileEventsByPubkey.set(key, arr);
    }

    for (const [pubkey, events] of profileEventsByPubkey.entries()) {
      const sorted = [...events].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
      const merged: any = {};
      for (const ev of sorted) {
        const data = this.safeJson(ev.content || '{}');
        for (const key of ['name', 'display_name', 'displayName', 'username', 'about', 'picture', 'website', 'lud16', 'lud06']) {
          const value = data[key];
          if ((merged[key] === undefined || merged[key] === null || merged[key] === '') && typeof value === 'string' && value.trim()) {
            merged[key] = value.trim();
          }
        }
      }
      if (Object.keys(merged).length) metadataByPubkey.set(pubkey, merged);
    }

    const latestCharity = new Map<string, any>();
    for (const ev of charityEvents) {
      const prev = latestCharity.get((ev as any).pubkey);
      if (!prev || (ev as any).created_at > prev.created_at) latestCharity.set((ev as any).pubkey, ev);
    }

    const charities: CharityProfile[] = [];

    for (const [pubkey, charityEvent] of latestCharity.entries()) {
      const metadata = metadataByPubkey.get(pubkey) || {};
      const extra = this.safeJson(charityEvent.content) as CharityExtraFields;

      const resolvedName = [
        metadata?.display_name,
        metadata?.displayName,
        metadata?.name,
        metadata?.username
      ].find((v: any) => typeof v === 'string' && v.trim().length > 0);
      const cachedActivity = cachedActivityStats.get(pubkey);

      charities.push({
        pubkey,
        npub: nip19.npubEncode(pubkey),
        name: resolvedName?.trim() || abbreviatedNpub(nip19.npubEncode(pubkey)),
        about: metadata?.about || '',
        picture: metadata?.picture,
        website: metadata?.website,
        lud16: metadata?.lud16,
        lud06: metadata?.lud06,
        profilePending: !metadataByPubkey.has(pubkey),
        profileUnavailable: false,
        followers: cachedFollowerCounts.get(pubkey) ?? 0,
        followersLoaded: cachedFollowerCounts.has(pubkey),
        activityLoaded: !!cachedActivity,
        flags: cachedActivity?.flags ?? 0,
        hidden: cachedActivity?.hidden ?? false,
        ratingAvg: cachedActivity?.ratingAvg ?? 0,
        ratingCount: cachedActivity?.ratingCount ?? 0,
        zappedSats: cachedActivity?.zappedSats ?? 0,
        profileUpdatedAt: Number((charityEvent as any).created_at) || 0,
        charity: {
          shortDescription: extra?.shortDescription,
          description: extra?.description,
          country: extra?.country,
          category: extra?.category,
          donationMessage: extra?.donationMessage,
          lightningAddress: extra?.lightningAddress,
          suggestedDonationsEnabled: normalizeSuggestedDonationsEnabled(extra?.suggestedDonationsEnabled),
          suggestedDonationAmounts: normalizeSuggestedDonationAmounts(extra?.suggestedDonationAmounts),
          isVisible: extra?.isVisible ?? true,

        }
      });
    }

    const sorted = sortCharityProfiles(charities).slice(0, limit);
    const merged = mergeCharityProfiles(this.readStoredCharityCache(limit), sorted);
    this.writeCharityCache(merged);
    return { charities: merged, fromCache: false };
  }

  async loadCharities(limit = 100): Promise<CharityProfile[]> {
    const appRelays = this.getActiveRelays();
    const kind0Relays = this.getKind0ReadRelays();

    const charityEvents = await this.pool.querySync(appRelays, {
      kinds: [KIND_CHARITY_PROFILE],
      '#d': ['proofofheart-charity-profile-v1'],
      // Keep an over-fetch buffer for relay duplicates, but avoid very high fan-out.
      // This reduces 30078 fetch payload without changing selection semantics.
      limit: Math.max(limit * 2, limit + 50)
    });

    const pubkeys = [...new Set(charityEvents.map((e: any) => e.pubkey))];
    if (!pubkeys.length) {
      return [];
    }

    const profileEvents = await this.pool.querySync(kind0Relays, {
      kinds: [0],
      authors: pubkeys,
      // Same strategy as 30078: enough headroom for duplicates + replaceable history,
      // while reducing load on large relay responses.
      limit: Math.max(limit * 2, pubkeys.length * 2, 100)
    });

    const [reports, ratings, followers, zapReceipts] = await Promise.all([
      this.pool.querySync(appRelays, {
        kinds: [KIND_REPORT],
        '#p': pubkeys,
        limit: limit * 10
      }),
      this.pool.querySync(appRelays, {
        kinds: [KIND_CHARITY_RATING],
        '#p': pubkeys,
        limit: limit * 10
      }),
      this.pool.querySync(kind0Relays, {
        kinds: [3],
        '#p': pubkeys,
        limit: limit * 50
      }),
      this.pool.querySync(appRelays, {
        kinds: [9735],
        '#p': pubkeys,
        limit: limit * 100
      })
    ]);

    const metadataByPubkey = new Map<string, any>();
    const profileEventsByPubkey = new Map<string, any[]>();
    for (const ev of profileEvents as any[]) {
      const key = ev.pubkey;
      const arr = profileEventsByPubkey.get(key) ?? [];
      arr.push(ev);
      profileEventsByPubkey.set(key, arr);
    }

    for (const [pubkey, events] of profileEventsByPubkey.entries()) {
      const sorted = [...events].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
      const merged: any = {};
      for (const ev of sorted) {
        const data = this.safeJson(ev.content || '{}');
        for (const key of ['name', 'display_name', 'displayName', 'username', 'about', 'picture', 'website', 'lud16', 'lud06']) {
          const value = data[key];
          if ((merged[key] === undefined || merged[key] === null || merged[key] === '') && typeof value === 'string' && value.trim()) {
            merged[key] = value.trim();
          }
        }
      }
      if (Object.keys(merged).length) metadataByPubkey.set(pubkey, merged);
    }

    const latestCharity = new Map<string, any>();
    for (const ev of charityEvents) {
      const prev = latestCharity.get((ev as any).pubkey);
      if (!prev || (ev as any).created_at > prev.created_at) latestCharity.set((ev as any).pubkey, ev);
    }

    const latestReportByReporterAndTarget = new Map<string, any>();
    for (const ev of reports as any[]) {
      const p = ev.tags.find((t: string[]) => t[0] === 'p')?.[1];
      if (!p) continue;
      const key = `${ev.pubkey}:${p}`;
      const prev = latestReportByReporterAndTarget.get(key);
      if (!prev || (ev.created_at || 0) > (prev.created_at || 0)) {
        latestReportByReporterAndTarget.set(key, ev);
      }
    }

    const flagMap = new Map<string, Set<string>>();
    for (const ev of latestReportByReporterAndTarget.values()) {
      const p = ev.tags.find((t: string[]) => t[0] === 'p')?.[1];
      if (!p) continue;
      const stateTag = ev.tags.find((t: string[]) => t[0] === 'report_state')?.[1];
      const isFlagged = stateTag === '0' ? false : true;
      if (!isFlagged) continue;
      if (!flagMap.has(p)) flagMap.set(p, new Set());
      flagMap.get(p)!.add(ev.pubkey);
    }

    const followerMap = new Map<string, Set<string>>();
    for (const ev of followers as any[]) {
      const targetTags = ev.tags.filter((t: string[]) => t[0] === 'p' && pubkeys.includes(t[1]));
      for (const [, target] of targetTags) {
        if (!followerMap.has(target)) followerMap.set(target, new Set());
        followerMap.get(target)!.add(ev.pubkey);
      }
    }

    const stableFollowerCounts = await this.loadStableFollowerCounts(pubkeys, followerMap);

    const ratingMap = ratingStatsByRecipient(ratings as any[], pubkeys);

    const zapMap = totalZapSatsByRecipient(zapReceipts as any[], pubkeys);

    const charities: CharityProfile[] = [];

    for (const [pubkey, charityEvent] of latestCharity.entries()) {
      const metadata = metadataByPubkey.get(pubkey) || {};
      const extra = this.safeJson(charityEvent.content) as CharityExtraFields;
      const flags = flagMap.get(pubkey)?.size ?? 0;
      const rating = ratingMap.get(pubkey) ?? { total: 0, count: 0 };

      const resolvedName = [
        metadata?.display_name,
        metadata?.displayName,
        metadata?.name,
        metadata?.username
      ].find((v: any) => typeof v === 'string' && v.trim().length > 0);

      charities.push({
        pubkey,
        npub: nip19.npubEncode(pubkey),
        name: resolvedName?.trim() || abbreviatedNpub(nip19.npubEncode(pubkey)),
        about: metadata?.about || '',
        picture: metadata?.picture,
        website: metadata?.website,
        lud16: metadata?.lud16,
        lud06: metadata?.lud06,
        profilePending: !metadataByPubkey.has(pubkey),
        profileUnavailable: false,
        followers: stableFollowerCounts.get(pubkey) ?? followerMap.get(pubkey)?.size ?? 0,
        followersLoaded: true,
        activityLoaded: true,
        flags,
        hidden: flags >= FLAG_HIDE_THRESHOLD,
        ratingAvg: rating.count ? rating.total / rating.count : 0,
        ratingCount: rating.count,
        zappedSats: zapMap.get(pubkey) || 0,
        profileUpdatedAt: Number((charityEvent as any).created_at) || 0,
        charity: {
          shortDescription: extra?.shortDescription,
          description: extra?.description,
          country: extra?.country,
          category: extra?.category,
          donationMessage: extra?.donationMessage,
          lightningAddress: extra?.lightningAddress,
          suggestedDonationsEnabled: normalizeSuggestedDonationsEnabled(extra?.suggestedDonationsEnabled),
          suggestedDonationAmounts: normalizeSuggestedDonationAmounts(extra?.suggestedDonationAmounts),
          isVisible: extra?.isVisible ?? true,

        }
      });
    }

    const sorted = sortCharityProfiles(charities).slice(0, limit);
    const merged = mergeCharityProfiles(this.readStoredCharityCache(limit), sorted);
    this.cacheCharityActivityStatsFromProfiles(merged);
    this.writeCharityCache(merged);
    return merged;
  }

  private safeJson(content: string): any {
    try {
      return JSON.parse(content || '{}');
    } catch {
      return {};
    }
  }
}


