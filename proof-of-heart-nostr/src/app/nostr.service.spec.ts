import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { applyRecoveredKind0Metadata, buildKind0ProfileMetadata, buildNip46ConnectUrl, ensureEventPubkeyForNip07, getNip46ProfilePermissions, hasCharityProfileChanges, mergeCharityProfiles, normalizeSuggestedDonationAmounts, normalizeSuggestedDonationsEnabled, parseNip57ZapReceipt, ratingStatsByRecipient, sortCharityProfiles, totalZapSatsByRecipient, zapReceiptSats, CharityProfile, NostrService } from './nostr.service';

describe('buildKind0ProfileMetadata', () => {
  it('updates editable Nostr profile fields while preserving unknown metadata', () => {
    const existing = {
      name: 'Old Name',
      display_name: 'Old Display',
      about: 'Old about',
      picture: 'https://example.org/old.png',
      banner: 'https://example.org/banner.png',
      nip05: 'charity@example.org',
      lud16: 'donate@example.org'
    };

    const next = buildKind0ProfileMetadata(existing, {
      name: 'My First Bitcoin',
      about: 'Bitcoin education',
      picture: 'https://myfirstbitcoin.org/logo.png',
      lud16: 'hello@myfirstbitcoin.org'
    });

    expect(next).toEqual({
      ...existing,
      name: 'My First Bitcoin',
      display_name: 'My First Bitcoin',
      about: 'Bitcoin education',
      picture: 'https://myfirstbitcoin.org/logo.png',
      lud16: 'hello@myfirstbitcoin.org'
    });
  });

  it('removes editable fields when the user clears them without touching unrelated fields', () => {
    const next = buildKind0ProfileMetadata(
      { name: 'Old Name', display_name: 'Old Display', about: 'Old about', picture: 'https://example.org/old.png', lud16: 'old@example.org', nip05: 'charity@example.org' },
      { name: '', about: '', picture: '', lud16: '' }
    );

    expect(next).toEqual({ nip05: 'charity@example.org' });
  });
});

describe('NostrService batched kind 0 recovery', () => {
  it('uses one cancellable subscription for all pending authors and merges their metadata', async () => {
    const service = new NostrService();
    const close = jasmine.createSpy('close');
    const subscribeMany = spyOn((service as any).pool, 'subscribeMany').and.callFake((_relays: string[], filter: any, params: any) => {
      queueMicrotask(() => {
        params.onevent({ pubkey: 'a'.repeat(64), created_at: 20, content: JSON.stringify({ name: 'Alpha' }) });
        params.onevent({ pubkey: 'b'.repeat(64), created_at: 20, content: JSON.stringify({ about: 'Beta bio' }) });
        params.onevent({ pubkey: 'c'.repeat(64), created_at: 20, content: JSON.stringify({ about: '   ', picture: 123 }) });
        params.oneose();
      });
      return { close };
    });
    const controller = new AbortController();

    const metadata = await service.loadKind0Profiles(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'a'.repeat(64)], controller.signal);

    expect(subscribeMany).toHaveBeenCalledTimes(1);
    const callArgs = subscribeMany.calls.mostRecent().args as any[];
    expect(callArgs[1].authors).toEqual(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]);
    expect(callArgs[2].abort).toEqual(jasmine.any(AbortSignal));
    expect(callArgs[2].abort).not.toBe(controller.signal);
    expect(metadata.get('a'.repeat(64))?.['name']).toBe('Alpha');
    expect(metadata.get('b'.repeat(64))?.['about']).toBe('Beta bio');
    expect(metadata.has('c'.repeat(64))).toBeFalse();
    expect(close).toHaveBeenCalled();
  });

  it('uses the newest valid profile-name fields without backfilling stale aliases', async () => {
    const service = new NostrService();
    spyOn((service as any).pool, 'subscribeMany').and.callFake((_relays: string[], _filter: any, params: any) => {
      queueMicrotask(() => {
        params.onevent({ pubkey: 'a'.repeat(64), created_at: 10, content: JSON.stringify({ display_name: 'Stale display name' }) });
        params.onevent({ pubkey: 'a'.repeat(64), created_at: 20, content: JSON.stringify({ name: 'Fresh name' }) });
        params.oneose();
      });
      return { close: () => undefined };
    });

    const metadata = await service.loadKind0Profiles(['a'.repeat(64)], new AbortController().signal);

    expect(metadata.get('a'.repeat(64))?.['name']).toBe('Fresh name');
    expect(metadata.get('a'.repeat(64))?.['display_name']).toBeUndefined();
  });

  it('ignores malformed non-object metadata without losing valid profiles in the batch', async () => {
    const service = new NostrService();
    spyOn((service as any).pool, 'subscribeMany').and.callFake((_relays: string[], _filter: any, params: any) => {
      queueMicrotask(() => {
        params.onevent({ pubkey: 'a'.repeat(64), created_at: 20, content: 'null' });
        params.onevent({ pubkey: 'b'.repeat(64), created_at: 20, content: JSON.stringify({ display_name: 'Valid donor' }) });
        params.oneose();
      });
      return { close: () => undefined };
    });

    const metadata = await service.loadKind0Profiles(['a'.repeat(64), 'b'.repeat(64)], new AbortController().signal);

    expect(metadata.has('a'.repeat(64))).toBeFalse();
    expect(metadata.get('b'.repeat(64))?.['display_name']).toBe('Valid donor');
  });

  it('closes the batched relay subscription and waits for closure when recovery is aborted', async () => {
    const service = new NostrService();
    let releaseClose!: () => void;
    const close = jasmine.createSpy('close').and.returnValue(new Promise<void>((resolve) => { releaseClose = resolve; }));
    spyOn((service as any).pool, 'subscribeMany').and.returnValue({ close });
    const controller = new AbortController();
    let resolved = false;

    const resultPromise = service.loadKind0Profiles(['a'.repeat(64)], controller.signal).then((result) => {
      resolved = true;
      return result;
    });
    controller.abort();
    await Promise.resolve();

    expect(close).toHaveBeenCalled();
    expect(resolved).toBeFalse();
    releaseClose();
    await expectAsync(resultPromise).toBeResolvedTo(new Map());
    expect(resolved).toBeTrue();
  });

  it('hard-stops a relay round that never reaches EOSE', fakeAsync(() => {
    const service = new NostrService();
    const close = jasmine.createSpy('close');
    spyOn((service as any).pool, 'subscribeMany').and.returnValue({ close });
    let resolved = false;

    void service.loadKind0Profiles(['a'.repeat(64)], new AbortController().signal).then(() => { resolved = true; });
    tick(3_499);
    flushMicrotasks();
    expect(resolved).toBeFalse();
    tick(1);
    flushMicrotasks();

    expect(close).toHaveBeenCalledWith('profile recovery timed out');
    expect(resolved).toBeTrue();
  }));
});

describe('ensureEventPubkeyForNip07', () => {
  it('adds the signer pubkey before signEvent for Flamingo compatibility', async () => {
    const event = {
      kind: 1,
      created_at: 123,
      tags: [],
      content: 'hello world'
    };

    const withPubkey = await ensureEventPubkeyForNip07(event, async () => 'donor-pubkey');

    expect(withPubkey).toEqual({ ...event, pubkey: 'donor-pubkey' });
    expect('pubkey' in event).toBeFalse();
  });

  it('keeps an existing pubkey without asking the signer again', async () => {
    const event = {
      kind: 9734,
      created_at: 123,
      tags: [],
      content: '',
      pubkey: 'existing-pubkey'
    };
    let askedForPubkey = false;

    const withPubkey = await ensureEventPubkeyForNip07(event, async () => {
      askedForPubkey = true;
      return 'other-pubkey';
    });

    expect(withPubkey).toEqual(event);
    expect(askedForPubkey).toBeFalse();
  });
});

describe('profile editor save helpers', () => {
  it('accepts only four valid suggested amounts and a real boolean enablement value', () => {
    expect(normalizeSuggestedDonationAmounts([5, 15, 30, 60])).toEqual([5, 15, 30, 60]);
    expect(normalizeSuggestedDonationAmounts([5, 15, 30])).toEqual([10, 20, 50, 100]);
    expect(normalizeSuggestedDonationAmounts([5, '', 30, 60])).toEqual([10, 20, 50, 100]);
    expect(normalizeSuggestedDonationAmounts([0.001, 15, 30, 60])).toEqual([10, 20, 50, 100]);
    expect(normalizeSuggestedDonationAmounts([5, 15, Number.POSITIVE_INFINITY, 60])).toEqual([10, 20, 50, 100]);
    expect(normalizeSuggestedDonationsEnabled(false)).toBeFalse();
    expect(normalizeSuggestedDonationsEnabled('false')).toBeTrue();
    expect(normalizeSuggestedDonationsEnabled(0)).toBeTrue();
  });

  it('preserves normalized suggested donation settings through cached charity deserialization', () => {
    const service = new NostrService();
    const cached = (service as any).coerceCachedCharity({
      pubkey: 'a'.repeat(64),
      npub: 'npub1cached',
      name: 'Cached charity',
      charity: {
        suggestedDonationsEnabled: false,
        suggestedDonationAmounts: [5, 15, 30, 60],
        isVisible: true
      }
    });

    expect(cached.charity.suggestedDonationsEnabled).toBeFalse();
    expect(cached.charity.suggestedDonationAmounts).toEqual([5, 15, 30, 60]);
  });

  it('keeps rich v2 cache metadata but migrates legacy generated fallback names back to pending', () => {
    const service = new NostrService();
    const rich = (service as any).coerceCachedCharity({
      pubkey: 'a'.repeat(64),
      npub: 'npub1rich',
      name: 'Rich charity',
      about: 'Known profile',
      charity: { isVisible: true }
    });
    const legacyFallback = (service as any).coerceCachedCharity({
      pubkey: 'b'.repeat(64),
      npub: 'npub1legacyfallbackvalue',
      name: 'Charity npub1legacyfal…',
      charity: { isVisible: true }
    });
    const legitimatePrefix = (service as any).coerceCachedCharity({
      pubkey: 'c'.repeat(64),
      npub: 'npub1legitimate',
      name: 'Charity npub fundraiser',
      charity: { isVisible: true }
    });

    expect(rich.name).toBe('Rich charity');
    expect(rich.profilePending).toBeFalse();
    expect(legacyFallback.name).toBe('npub1legacyfal…');
    expect(legacyFallback.profilePending).toBeTrue();
    expect(legitimatePrefix.name).toBe('Charity npub fundraiser');
    expect(legitimatePrefix.profilePending).toBeFalse();
  });

  it('does not treat a cleared legacy shortDescription as an app profile change by itself', () => {
    expect(hasCharityProfileChanges(
      { description: 'Long', country: 'El Salvador', category: 'Education', isVisible: true },
      { description: 'Long', country: 'El Salvador', category: 'Education', isVisible: true, shortDescription: '' }
    )).toBeFalse();
  });

  it('does not treat legacy app-specific lightningAddress changes as app profile changes', () => {
    expect(hasCharityProfileChanges(
      { description: 'Long', country: 'El Salvador', category: 'Education', isVisible: true, lightningAddress: 'old@example.com' },
      { description: 'Long', country: 'El Salvador', category: 'Education', isVisible: true, lightningAddress: '' }
    )).toBeFalse();
  });

  it('detects real app profile field changes', () => {
    expect(hasCharityProfileChanges(
      { description: 'Long', country: 'El Salvador', category: 'Education', isVisible: true },
      { description: 'Updated', country: 'El Salvador', category: 'Education', isVisible: true, shortDescription: '' }
    )).toBeTrue();
  });

  it('detects suggested donation setting changes but not equal amount arrays', () => {
    expect(hasCharityProfileChanges(
      { suggestedDonationsEnabled: true, suggestedDonationAmounts: [10, 20, 50, 100] },
      { suggestedDonationsEnabled: true, suggestedDonationAmounts: [10, 20, 50, 100] }
    )).toBeFalse();
    expect(hasCharityProfileChanges(
      { suggestedDonationsEnabled: true, suggestedDonationAmounts: [10, 20, 50, 100] },
      { suggestedDonationsEnabled: false, suggestedDonationAmounts: [10, 20, 50, 100] }
    )).toBeTrue();
    expect(hasCharityProfileChanges(
      { suggestedDonationsEnabled: true, suggestedDonationAmounts: [10, 20, 50, 100] },
      { suggestedDonationsEnabled: true, suggestedDonationAmounts: [5, 25, 75] }
    )).toBeTrue();
  });
});

describe('NIP-46 profile editing permissions', () => {
  it('requests permissions for all profile editor signing actions', () => {
    const permissions = getNip46ProfilePermissions();

    expect(permissions).toContain('sign_event:0');
    expect(permissions).toContain('sign_event:24242');
    expect(permissions).toContain('sign_event:30078');
    expect(permissions).toContain('get_public_key');
  });

  it('builds a reusable Nostr Connect launch URL from an existing session', () => {
    const url = buildNip46ConnectUrl('2'.repeat(64), ['wss://relay.example'], 'pairing-secret', 'https://proofofheart.org');

    expect(url).toContain(`nostrconnect://${'2'.repeat(64)}`);
    expect(url).toContain('relay=wss%3A%2F%2Frelay.example');
    expect(url).toContain('secret=pairing-secret');
    expect(url).toContain('sign_event%3A9734');
  });
});

describe('signer detection', () => {
  let originalNostr: any;
  let originalUserAgent: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalNostr = (window as any).nostr;
    originalUserAgent = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
    delete (window as any).nostr;
    window.localStorage.setItem('poh_nip46_session_v1', JSON.stringify({
      clientSecretKey: '1'.repeat(64),
      clientPubkey: '2'.repeat(64),
      relays: ['wss://relay.example'],
      secret: 'pairing-secret',
      remotePubkey: '3'.repeat(64),
      userPubkey: '4'.repeat(64),
      createdAt: Date.now()
    }));
  });

  afterEach(() => {
    if (originalNostr) (window as any).nostr = originalNostr;
    else delete (window as any).nostr;
    if (originalUserAgent) Object.defineProperty(Navigator.prototype, 'userAgent', originalUserAgent);
    window.localStorage.removeItem('poh_nip46_session_v1');
    window.localStorage.removeItem('poh_last_pubkey');
  });

  it('reuses cached remote signer sessions on Android so zaps do not require pairing every time', async () => {
    Object.defineProperty(Navigator.prototype, 'userAgent', {
      configurable: true,
      get: () => 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126 Mobile Safari/537.36'
    });
    const service = new NostrService();

    await expectAsync(service.hasSigner()).toBeResolvedTo(true);
    expect(service.hasNip46Session()).toBeTrue();
  });

  it('checks whether an existing NIP-46 session responds quickly', async () => {
    const service = new NostrService();
    spyOn(service as any, 'nip46Request').and.resolveTo('4'.repeat(64));

    await expectAsync(service.isNip46SessionResponsive(1500)).toBeResolvedTo(true);
    expect((service as any).nip46Request).toHaveBeenCalledWith('get_public_key', [], 1500);
    expect(window.localStorage.getItem('poh_last_pubkey')).toBe('4'.repeat(64));
  });

  it('treats a timed-out existing NIP-46 session as unresponsive without clearing it', async () => {
    const service = new NostrService();
    spyOn(service as any, 'nip46Request').and.rejectWith(new Error('Remote signer get_public_key timed out.'));

    await expectAsync(service.isNip46SessionResponsive(1500)).toBeResolvedTo(false);
    expect(service.hasNip46Session()).toBeTrue();
  });
});

describe('publishCharityProfile', () => {
  let originalNostr: any;

  beforeEach(() => {
    originalNostr = (window as any).nostr;
    delete (window as any).nostr;
    window.localStorage.setItem('poh_nip46_session_v1', JSON.stringify({
      clientSecretKey: '1'.repeat(64),
      clientPubkey: '2'.repeat(64),
      relays: ['wss://relay.example'],
      secret: 'pairing-secret',
      remotePubkey: '3'.repeat(64),
      userPubkey: '4'.repeat(64),
      createdAt: Date.now()
    }));
    window.localStorage.setItem('poh_last_pubkey', '4'.repeat(64));
  });

  afterEach(() => {
    if (originalNostr) (window as any).nostr = originalNostr;
    else delete (window as any).nostr;
    window.localStorage.removeItem('poh_nip46_session_v1');
    window.localStorage.removeItem('poh_last_pubkey');
  });

  it('uses the shared signer abstraction so remote signers can publish app profile events', async () => {
    const service = new NostrService();
    const signed = { id: 'signed-charity-profile', pubkey: '4'.repeat(64), kind: 30078, tags: [], content: '{}' };
    spyOn(service as any, 'signEventWithAvailableSigner').and.resolveTo(signed);
    spyOn(service as any, 'loadAuthorWriteRelays').and.resolveTo([]);
    const publish = jasmine.createSpy('publish').and.callFake((relays: string[]) => relays.map(() => Promise.resolve('ok')));
    (service as any).pool = {
      publish,
      querySync: async () => [signed]
    };

    const id = await service.publishCharityProfile({ description: 'Long description', isVisible: true });

    expect(id).toBe('signed-charity-profile');
    expect((publish.calls.mostRecent().args[0] as string[])).toContain('wss://offchain.pub');
    expect((service as any).signEventWithAvailableSigner).toHaveBeenCalled();
  });

  it('rejects a save when fewer than three independent production relays acknowledge it', async () => {
    const service = new NostrService();
    const signed = { id: 'signed-charity-profile', pubkey: '4'.repeat(64), kind: 30078, tags: [], content: '{}' };
    spyOn(service as any, 'signEventWithAvailableSigner').and.resolveTo(signed);
    spyOn(service as any, 'loadAuthorWriteRelays').and.resolveTo([]);
    (service as any).pool = {
      publish: (relays: string[]) => relays.map((_, index) => index < 2 ? Promise.resolve('ok') : Promise.reject(new Error('rejected'))),
      querySync: async () => [signed]
    };

    await expectAsync(service.publishCharityProfile({ description: 'Long description', isVisible: true }))
      .toBeRejectedWithError(/3 independent relays/);
  });

  it('requires the exact profile event to be readable from the acknowledgement quorum', async () => {
    const service = new NostrService();
    const signed = { id: 'new-profile-event', pubkey: '4'.repeat(64), kind: 30078, tags: [], content: '{}' };
    const old = { ...signed, id: 'old-profile-event' };
    spyOn(service as any, 'signEventWithAvailableSigner').and.resolveTo(signed);
    spyOn(service as any, 'loadAuthorWriteRelays').and.resolveTo([]);
    (service as any).pool = {
      publish: (relays: string[]) => relays.map(() => Promise.resolve('ok')),
      querySync: async () => [old]
    };

    await expectAsync(service.publishCharityProfile({ description: 'Long description', isVisible: true }))
      .toBeRejectedWithError(/could not be read back from 3 independent relays/);
  }, 15_000);
});

describe('mergeCharityProfiles', () => {
  it('keeps richer cached identity metadata when a newer relay response is missing kind 0', () => {
    const cached = {
      pubkey: 'cached-pubkey', npub: 'npub1cached', name: 'Cached charity', about: 'Cached bio',
      picture: 'https://example.com/cached.png', website: 'https://example.com', lud16: 'cached@example.com',
      followers: 4, followersLoaded: true, activityLoaded: true, flags: 0, hidden: false,
      ratingAvg: 0, ratingCount: 0, zappedSats: 0, profileUpdatedAt: 100,
      profilePending: false, charity: { isVisible: true }
    } as CharityProfile;
    const incomplete = {
      ...cached,
      name: 'npub1cached', about: '', picture: undefined, website: undefined, lud16: undefined,
      profileUpdatedAt: 200, profilePending: true
    } as CharityProfile;

    const [merged] = mergeCharityProfiles([cached], [incomplete]);

    expect(merged.name).toBe('Cached charity');
    expect(merged.about).toBe('Cached bio');
    expect(merged.picture).toBe('https://example.com/cached.png');
    expect(merged.website).toBe('https://example.com');
    expect(merged.lud16).toBe('cached@example.com');
    expect(merged.profilePending).toBeTrue();
  });

  it('applies recovered kind 0 metadata without changing charity settings or order', () => {
    const first = {
      pubkey: 'first', npub: 'npub1first', name: 'npub1first…', about: '', profilePending: true,
      followers: 0, flags: 0, hidden: false, ratingAvg: 0, ratingCount: 0, zappedSats: 0,
      charity: { country: 'NL', isVisible: true }
    } as CharityProfile;
    const second = { ...first, pubkey: 'second', npub: 'npub1second', name: 'Second', profilePending: false };

    const recovered = applyRecoveredKind0Metadata([first, second], new Map([
      ['first', { display_name: 'Recovered charity', about: 'Recovered bio', picture: 'https://example.com/recovered.png' }]
    ]));

    expect(recovered.map((charity) => charity.pubkey)).toEqual(['first', 'second']);
    expect(recovered[0].name).toBe('Recovered charity');
    expect(recovered[0].about).toBe('Recovered bio');
    expect(recovered[0].picture).toBe('https://example.com/recovered.png');
    expect(recovered[0].profilePending).toBeFalse();
    expect(recovered[0].profileUnavailable).toBeFalse();
    expect(recovered[0].charity.country).toBe('NL');
  });

  it('merges partial recovered metadata without erasing richer cached identity fields', () => {
    const cached = {
      pubkey: 'first', npub: 'npub1first', name: 'Cached name', about: 'Cached bio',
      picture: 'https://example.com/cached.png', website: 'https://example.com', lud16: 'cached@example.com',
      profilePending: true, followers: 0, flags: 0, hidden: false, ratingAvg: 0, ratingCount: 0, zappedSats: 0,
      charity: { isVisible: true }
    } as CharityProfile;

    const [recovered] = applyRecoveredKind0Metadata([cached], new Map([['first', { about: 'Fresh bio' }]]));

    expect(recovered.name).toBe('Cached name');
    expect(recovered.about).toBe('Fresh bio');
    expect(recovered.picture).toBe('https://example.com/cached.png');
    expect(recovered.website).toBe('https://example.com');
    expect(recovered.lud16).toBe('cached@example.com');
    expect(recovered.profilePending).toBeFalse();
  });

  it('preserves cached visual and follower fields when live refresh omits them', () => {
    const cached: CharityProfile = {
      pubkey: 'cached-pubkey',
      npub: 'npub1cached',
      name: 'Cached charity',
      about: 'cached about',
      picture: 'https://example.com/cached.png',
      website: 'https://example.com',
      lud16: 'cached@example.com',
      lud06: 'lnurl1cached',
      followers: 42,
      followersLoaded: true,
      activityLoaded: true,
      flags: 2,
      hidden: false,
      ratingAvg: 4.5,
      ratingCount: 9,
      zappedSats: 1234,
      profileUpdatedAt: 200,
      charity: {
        shortDescription: 'cached short',
        description: 'cached description',
        country: 'US',
        category: 'Education',
        donationMessage: 'cached donate',
        lightningAddress: 'cached@example.com',
        isVisible: true
      }
    };

    const fresh: CharityProfile = {
      ...cached,
      about: '',
      picture: undefined,
      website: undefined,
      lud16: undefined,
      lud06: undefined,
      followers: 0,
      followersLoaded: false,
      activityLoaded: false,
      flags: 0,
      hidden: false,
      ratingAvg: 0,
      ratingCount: 0,
      zappedSats: 0,
      profileUpdatedAt: 100,
      charity: {
        shortDescription: 'fresh short',
        description: '',
        country: 'US',
        category: 'Education',
        donationMessage: undefined,
        lightningAddress: undefined,
        isVisible: true
      }
    };

    const [merged] = mergeCharityProfiles([cached], [fresh]);

    expect(merged.picture).toBe(cached.picture);
    expect(merged.website).toBe(cached.website);
    expect(merged.followers).toBe(cached.followers);
    expect(merged.followersLoaded).toBeTrue();
    expect(merged.flags).toBe(2);
    expect(merged.ratingAvg).toBe(4.5);
    expect(merged.ratingCount).toBe(9);
    expect(merged.zappedSats).toBe(1234);
    expect(merged.activityLoaded).toBeTrue();
    expect(merged.charity.shortDescription).toBe('cached short');
    expect(merged.charity.description).toBe('cached description');
    expect(merged.charity.donationMessage).toBe('cached donate');
    expect(merged.charity.lightningAddress).toBe('cached@example.com');
    expect(merged.profileUpdatedAt).toBe(200);
  });

  it('keeps cached activity chips when a newer minimal refresh has not loaded them yet', () => {
    const cached: CharityProfile = {
      pubkey: 'cached-pubkey',
      npub: 'npub1cached',
      name: 'Cached charity',
      about: 'cached about',
      followers: 42,
      followersLoaded: true,
      activityLoaded: true,
      flags: 2,
      hidden: false,
      ratingAvg: 4.5,
      ratingCount: 9,
      zappedSats: 1234,
      profileUpdatedAt: 100,
      charity: { isVisible: true }
    };

    const fresh: CharityProfile = {
      ...cached,
      followersLoaded: false,
      activityLoaded: false,
      flags: 0,
      hidden: false,
      ratingAvg: 0,
      ratingCount: 0,
      zappedSats: 0,
      profileUpdatedAt: 200
    };

    const [merged] = mergeCharityProfiles([cached], [fresh]);

    expect(merged.flags).toBe(2);
    expect(merged.ratingAvg).toBe(4.5);
    expect(merged.ratingCount).toBe(9);
    expect(merged.zappedSats).toBe(1234);
    expect(merged.activityLoaded).toBeTrue();
    expect(merged.profileUpdatedAt).toBe(200);
  });

  it('updates cached profile fields when the incoming snapshot is newer', () => {
    const cached: CharityProfile = {
      pubkey: 'cached-pubkey',
      npub: 'npub1cached',
      name: 'Cached charity',
      about: 'cached about',
      followers: 42,
      followersLoaded: true,
      activityLoaded: true,
      flags: 2,
      hidden: false,
      ratingAvg: 4.5,
      ratingCount: 9,
      zappedSats: 1234,
      profileUpdatedAt: 100,
      charity: {
        shortDescription: 'cached short',
        description: 'cached description',
        country: 'US',
        category: 'Education',
        donationMessage: 'cached donate',
        lightningAddress: 'cached@example.com',
        isVisible: true
      }
    };

    const fresh: CharityProfile = {
      ...cached,
      about: 'fresh about',
      followers: 99,
      followersLoaded: true,
      profileUpdatedAt: 200,
      charity: {
        shortDescription: 'fresh short',
        description: 'fresh description',
        country: 'GB',
        category: 'Health',
        donationMessage: 'fresh donate',
        lightningAddress: 'fresh@example.com',
        isVisible: false
      }
    };

    const [merged] = mergeCharityProfiles([cached], [fresh]);

    expect(merged.about).toBe('fresh about');
    expect(merged.followers).toBe(99);
    expect(merged.profileUpdatedAt).toBe(200);
    expect(merged.charity.shortDescription).toBe('fresh short');
    expect(merged.charity.country).toBe('GB');
    expect(merged.charity.isVisible).toBeFalse();
  });

  it('does not keep cached charities that are missing from an authoritative relay refresh', () => {
    const cachedMissing: CharityProfile = {
      pubkey: 'missing-pubkey',
      npub: 'npub1missing',
      name: 'Temporarily Missing Charity',
      about: 'cached about',
      followers: 0,
      followersLoaded: false,
      flags: 0,
      hidden: false,
      ratingAvg: 0,
      ratingCount: 0,
      zappedSats: 0,
      profileUpdatedAt: 100,
      charity: { shortDescription: 'cached short', isVisible: true }
    };

    const freshOnly: CharityProfile = {
      pubkey: 'fresh-pubkey',
      npub: 'npub1fresh',
      name: 'Fresh Charity',
      about: '',
      followers: 0,
      followersLoaded: false,
      flags: 0,
      hidden: false,
      ratingAvg: 0,
      ratingCount: 0,
      zappedSats: 0,
      profileUpdatedAt: 200,
      charity: { isVisible: true }
    };

    const merged = mergeCharityProfiles([cachedMissing], [freshOnly]);

    expect(merged.map((charity) => charity.pubkey)).not.toContain('missing-pubkey');
    expect(merged.map((charity) => charity.pubkey)).toContain('fresh-pubkey');
  });
});

describe('sortCharityProfiles', () => {
  it('sorts by recency and keeps Proof of Heart last', () => {
    const sorted = sortCharityProfiles([
      {
        pubkey: 'older',
        npub: 'npub1older',
        name: 'Older Charity',
        about: '',
        followers: 0,
        hidden: false,
        flags: 0,
        ratingAvg: 0,
        ratingCount: 0,
        zappedSats: 0,
        profileUpdatedAt: 100,
        charity: {}
      },
      {
        pubkey: 'newer',
        npub: 'npub1newer',
        name: 'Newer Charity',
        about: '',
        followers: 0,
        hidden: false,
        flags: 0,
        ratingAvg: 0,
        ratingCount: 0,
        zappedSats: 0,
        profileUpdatedAt: 200,
        charity: {}
      },
      {
        pubkey: '1839e595671de0af8cb8a217f2aa579bb84c14a5d6f50ac466ef78676ec94b2d',
        npub: 'npub1poh',
        name: 'Proof of Heart',
        about: '',
        followers: 0,
        hidden: false,
        flags: 0,
        ratingAvg: 0,
        ratingCount: 0,
        zappedSats: 0,
        profileUpdatedAt: 999,
        charity: {}
      }
    ] as CharityProfile[]);

    expect(sorted.map((c) => c.name)).toEqual(['Newer Charity', 'Older Charity', 'Proof of Heart']);
  });
});

describe('zap receipt stats', () => {
  it('counts standard zap receipts from bolt11 tags', () => {
    const receipts = [
      {
        kind: 9735,
        tags: [
          ['p', 'recipient-a'],
          ['bolt11', 'lnbc10u1p000000pp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq']
        ]
      },
      {
        kind: 9735,
        tags: [
          ['p', 'recipient-a'],
          ['bolt11', 'lnbc5u1p000000pp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq']
        ]
      },
      {
        kind: 9735,
        tags: [
          ['p', 'other-recipient'],
          ['bolt11', 'lnbc1u1p000000pp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq']
        ]
      }
    ];

    const totals = totalZapSatsByRecipient(receipts, ['recipient-a']);

    expect(totals.get('recipient-a')).toBe(1500);
    expect(totals.has('other-recipient')).toBeFalse();
  });

  it('deduplicates zap receipts by event id across relays', () => {
    const receipt = {
      id: 'receipt-1',
      kind: 9735,
      created_at: 123456,
      tags: [
        ['p', 'recipient-a'],
        ['bolt11', 'lnbc10u1p000000pp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq']
      ]
    };

    const totals = totalZapSatsByRecipient([receipt, { ...receipt }], ['recipient-a']);

    expect(totals.get('recipient-a')).toBe(1000);
  });

  it('matches the recipient when receipts have multiple p tags', () => {
    const totals = totalZapSatsByRecipient([
      {
        id: 'receipt-1',
        kind: 9735,
        tags: [
          ['p', 'donor-pubkey'],
          ['p', 'recipient-a'],
          ['bolt11', 'lnbc10u1p000000pp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq']
        ]
      }
    ], ['recipient-a']);

    expect(totals.get('recipient-a')).toBe(1000);
  });

  it('prefers the paid bolt11 amount over receipt/request amount tags', () => {
    const sats = zapReceiptSats({
      kind: 9735,
      tags: [
        ['p', 'recipient-a'],
        ['amount', '21000'],
        ['bolt11', 'lnbc10u1p000000pp5qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'],
        ['description', JSON.stringify({
          kind: 9734,
          tags: [['amount', '21000']]
        })]
      ]
    });

    expect(sats).toBe(1000);
  });

  it('parses receipt amount tags with msat suffix when bolt11 is unavailable', () => {
    const sats = zapReceiptSats({
      kind: 9735,
      tags: [
        ['p', 'recipient-a'],
        ['amount', '21000msat']
      ]
    });

    expect(sats).toBe(21);
  });

  it('falls back to the zap request amount in the description tag', () => {
    const sats = zapReceiptSats({
      kind: 9735,
      tags: [
        ['p', 'recipient-a'],
        ['description', JSON.stringify({
          kind: 9734,
          tags: [['amount', '21000']]
        })]
      ]
    });

    expect(sats).toBe(21);
  });

  it('parses display records only from standard NIP-57 zap receipts', () => {
    const receipt = parseNip57ZapReceipt({
      id: 'receipt-1',
      kind: 9735,
      created_at: 123456,
      pubkey: 'lnurl-server',
      tags: [
        ['p', 'recipient-a'],
        ['amount', '21000'],
        ['description', JSON.stringify({
          id: 'zap-request-1',
          kind: 9734,
          pubkey: 'donor-a',
          content: 'great work',
          tags: [['amount', '21000'], ['p', 'recipient-a']]
        })]
      ]
    });

    expect(receipt).toEqual({
      receiptId: 'receipt-1',
      zapRequestId: 'zap-request-1',
      donorPubkey: 'donor-a',
      recipientPubkey: 'recipient-a',
      sats: 21,
      createdAt: 123456,
      comment: 'great work'
    });

    expect(parseNip57ZapReceipt({ kind: 30079, tags: [['p', 'recipient-a']] })).toBeNull();
  });
});


describe('ratingStatsByRecipient', () => {
  it('counts only the latest active rating per rater and recipient', () => {
    const stats = ratingStatsByRecipient([
      { pubkey: 'alice', created_at: 100, tags: [['p', 'charity-a'], ['rating', '5']] },
      { pubkey: 'alice', created_at: 200, tags: [['p', 'charity-a'], ['rating', '3'], ['rating_state', '1']] },
      { pubkey: 'bob', created_at: 150, tags: [['p', 'charity-a'], ['rating', '4']] },
      { pubkey: 'carol', created_at: 180, tags: [['p', 'charity-a'], ['rating', '2']] },
      { pubkey: 'carol', created_at: 210, tags: [['p', 'charity-a'], ['rating_state', '0']] },
      { pubkey: 'dan', created_at: 220, tags: [['p', 'charity-b'], ['rating', '5']] }
    ], ['charity-a']);

    expect(stats.get('charity-a')).toEqual({ total: 7, count: 2 });
    expect(stats.has('charity-b')).toBeFalse();
  });
});
