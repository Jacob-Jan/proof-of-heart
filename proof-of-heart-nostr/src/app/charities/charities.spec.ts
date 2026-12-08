import { fakeAsync, flushMicrotasks, TestBed, tick } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { MatSnackBar } from '@angular/material/snack-bar';
import { CharitiesComponent, selectCharityCardSummary } from './charities';
import { CharityProfile, NostrService } from '../nostr.service';

describe('selectCharityCardSummary', () => {
  it('uses the Nostr bio before the app short description', () => {
    expect(selectCharityCardSummary({
      about: 'Nostr bio',
      charity: {
        shortDescription: 'App short summary',
        description: '<p>Long rich description</p>'
      }
    })).toBe('Nostr bio');
  });

  it('falls back to the app short description without leaking long rich HTML', () => {
    expect(selectCharityCardSummary({
      about: '',
      charity: {
        shortDescription: 'App short summary',
        description: '<p>Long <strong>rich</strong> description</p>'
      }
    })).toBe('App short summary');
  });

  it('leaves the summary empty so the card can render a loading or unavailable state', () => {
    expect(selectCharityCardSummary({
      about: '',
      charity: {
        description: '<p>Long <strong>rich</strong> description</p>'
      }
    })).toBe('');
  });
});

describe('CharitiesComponent profile recovery', () => {
  function pendingCharity(): CharityProfile {
    return {
      pubkey: 'a'.repeat(64),
      npub: 'npub1pendingprofile',
      name: 'npub1pendingp…',
      about: '',
      profilePending: true,
      followers: 12,
      followersLoaded: true,
      activityLoaded: true,
      flags: 0,
      hidden: false,
      ratingAvg: 0,
      ratingCount: 0,
      zappedSats: 0,
      charity: { category: 'Education', country: 'NL', isVisible: true }
    };
  }

  function setup() {
    const pending = pendingCharity();
    const nostr = {
      loadCharitiesFast: jasmine.createSpy('loadCharitiesFast').and.resolveTo({ charities: [pending], fromCache: false }),
      loadCharities: jasmine.createSpy('loadCharities').and.resolveTo([pending]),
      loadKind0Profiles: jasmine.createSpy('loadKind0Profiles').and.resolveTo(new Map()),
      cacheRecoveredCharityProfiles: jasmine.createSpy('cacheRecoveredCharityProfiles'),
      setCharityFeedStatus: jasmine.createSpy('setCharityFeedStatus'),
      clearCharityFeedStatus: jasmine.createSpy('clearCharityFeedStatus'),
      getCurrentPubkey: jasmine.createSpy('getCurrentPubkey'),
      hasLocalOnboarding: jasmine.createSpy('hasLocalOnboarding')
    };
    TestBed.configureTestingModule({
      imports: [CharitiesComponent],
      providers: [
        { provide: NostrService, useValue: nostr },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        { provide: ActivatedRoute, useValue: {} },
        { provide: MatSnackBar, useValue: { open: jasmine.createSpy('open') } }
      ]
    });
    const fixture = TestBed.createComponent(CharitiesComponent);
    return { fixture, nostr, pending };
  }

  it('shows an intentional pending card and recovers missing kind 0 metadata in place', fakeAsync(() => {
    const { fixture, nostr } = setup();
    nostr.loadKind0Profiles.and.resolveTo(new Map([[pendingCharity().pubkey, {
      name: 'Recovered charity',
      about: 'Recovered bio',
      picture: 'https://example.com/recovered.png'
    }]]));

    fixture.detectChanges();
    flushMicrotasks();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.profile-placeholder')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.summary-skeleton')).not.toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('Short summary not available yet.');

    tick(2_000);
    flushMicrotasks();
    fixture.detectChanges();

    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(1);
    expect(nostr.loadKind0Profiles.calls.mostRecent().args[0]).toEqual(['a'.repeat(64)]);
    expect(nostr.loadKind0Profiles.calls.mostRecent().args[1]).toEqual(jasmine.any(AbortSignal));
    expect(fixture.componentInstance.charities[0].name).toBe('Recovered charity');
    expect(fixture.componentInstance.charities[0].profilePending).toBeFalse();
    expect(fixture.nativeElement.querySelector('.summary-skeleton')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Recovered bio');
    fixture.destroy();
  }));

  it('does not let delayed background enrichment overwrite a profile recovered in the meantime', fakeAsync(() => {
    const { fixture, nostr, pending } = setup();
    let resolveEnrichment!: (charities: CharityProfile[]) => void;
    nostr.loadCharities.and.returnValue(new Promise<CharityProfile[]>((resolve) => { resolveEnrichment = resolve; }));
    nostr.loadKind0Profiles.and.resolveTo(new Map([[pending.pubkey, {
      name: 'Recovered charity',
      about: 'Recovered bio',
      picture: 'https://example.com/recovered.png'
    }]]));
    fixture.detectChanges();
    flushMicrotasks();

    tick(2_000);
    flushMicrotasks();
    expect(fixture.componentInstance.charities[0].profilePending).toBeFalse();

    resolveEnrichment([{ ...pending, followers: 99, followersLoaded: true, profilePending: true }]);
    flushMicrotasks();
    fixture.detectChanges();

    expect(fixture.componentInstance.charities[0].name).toBe('Recovered charity');
    expect(fixture.componentInstance.charities[0].about).toBe('Recovered bio');
    expect(fixture.componentInstance.charities[0].picture).toBe('https://example.com/recovered.png');
    expect(fixture.componentInstance.charities[0].profilePending).toBeFalse();
    expect(fixture.componentInstance.charities[0].followers).toBe(99);
    fixture.destroy();
  }));

  it('cancels pending profile retries when the component is destroyed', fakeAsync(() => {
    const { fixture, nostr } = setup();
    fixture.detectChanges();
    flushMicrotasks();

    fixture.destroy();
    tick(40_000);
    flushMicrotasks();

    expect(nostr.loadKind0Profiles).not.toHaveBeenCalled();
  }));

  it('ignores a fast charity load that resolves after destruction', fakeAsync(() => {
    const { fixture, nostr, pending } = setup();
    let resolveFast!: (result: { charities: CharityProfile[]; fromCache: boolean }) => void;
    nostr.loadCharitiesFast.and.returnValue(new Promise((resolve) => { resolveFast = resolve; }));
    fixture.detectChanges();

    fixture.destroy();
    resolveFast({ charities: [pending], fromCache: false });
    flushMicrotasks();

    expect(nostr.loadCharities).not.toHaveBeenCalled();
    expect(nostr.clearCharityFeedStatus).toHaveBeenCalledTimes(1);
  }));

  it('ignores delayed enrichment that resolves after destruction', fakeAsync(() => {
    const { fixture, nostr, pending } = setup();
    let resolveEnrichment!: (charities: CharityProfile[]) => void;
    nostr.loadCharities.and.returnValue(new Promise((resolve) => { resolveEnrichment = resolve; }));
    fixture.detectChanges();
    flushMicrotasks();
    const statusCallsBeforeDestroy = nostr.setCharityFeedStatus.calls.count();

    fixture.destroy();
    resolveEnrichment([{ ...pending, followers: 99, followersLoaded: true }]);
    flushMicrotasks();

    expect(nostr.setCharityFeedStatus.calls.count()).toBe(statusCallsBeforeDestroy);
    expect(nostr.clearCharityFeedStatus).toHaveBeenCalledTimes(1);
  }));

  it('does not count hidden time toward the retry delay', fakeAsync(() => {
    let hidden = false;
    spyOnProperty(document, 'hidden', 'get').and.callFake(() => hidden);
    const { fixture, nostr } = setup();
    fixture.detectChanges();
    flushMicrotasks();

    tick(1_000);
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    tick(20_000);
    expect(nostr.loadKind0Profiles).not.toHaveBeenCalled();

    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    tick(1_999);
    expect(nostr.loadKind0Profiles).not.toHaveBeenCalled();
    tick(1);
    flushMicrotasks();
    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(1);
    fixture.destroy();
  }));

  it('aborts an in-flight batch when hidden and restarts it without overlap when visible', fakeAsync(() => {
    let hidden = false;
    let aborted = false;
    spyOnProperty(document, 'hidden', 'get').and.callFake(() => hidden);
    const { fixture, nostr } = setup();
    nostr.loadKind0Profiles.and.callFake((_pubkeys: string[], signal: AbortSignal) => new Promise<Map<string, Record<string, any>>>((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        resolve(new Map());
      }, { once: true });
    }));
    fixture.detectChanges();
    flushMicrotasks();

    tick(2_000);
    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(1);
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    flushMicrotasks();
    expect(aborted).toBeTrue();

    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    tick(1_999);
    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(1);
    tick(1);
    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(2);
    fixture.destroy();
    flushMicrotasks();
  }));

  it('does not schedule stale work when reload aborts an active recovery round', fakeAsync(() => {
    const { fixture, nostr } = setup();
    let activeRounds = 0;
    let maxActiveRounds = 0;
    nostr.loadKind0Profiles.and.callFake((_pubkeys: string[], signal: AbortSignal) => new Promise<Map<string, Record<string, any>>>((resolve) => {
      activeRounds += 1;
      maxActiveRounds = Math.max(maxActiveRounds, activeRounds);
      signal.addEventListener('abort', () => {
        activeRounds -= 1;
        resolve(new Map());
      }, { once: true });
    }));
    fixture.detectChanges();
    flushMicrotasks();
    tick(2_000);
    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(1);

    void fixture.componentInstance.reload();
    flushMicrotasks();
    expect(activeRounds).toBe(0);
    tick(1_999);
    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(1);
    tick(1);
    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(2);
    expect(maxActiveRounds).toBe(1);

    fixture.destroy();
    flushMicrotasks();
  }));

  it('uses bounded 2s, 8s and 30s retries before showing the temporary unavailable state', fakeAsync(() => {
    const { fixture, nostr } = setup();
    fixture.detectChanges();
    flushMicrotasks();

    tick(2_000);
    flushMicrotasks();
    tick(8_000);
    flushMicrotasks();
    tick(30_000);
    flushMicrotasks();
    fixture.detectChanges();

    expect(nostr.loadKind0Profiles).toHaveBeenCalledTimes(3);
    expect(fixture.componentInstance.charities[0].profilePending).toBeFalse();
    expect(fixture.componentInstance.charities[0].profileUnavailable).toBeTrue();
    expect(fixture.nativeElement.textContent).toContain('Profile details temporarily unavailable.');
    fixture.destroy();
  }));
});
