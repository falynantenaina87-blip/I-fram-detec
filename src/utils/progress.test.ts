import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgressTracker, formatDurationFr, formatSpeedFr } from './progress.ts';

test('ProgressTracker computes accurate speed and ETA from real execution rate', () => {
  let now = 1_000_000;
  const tracker = new ProgressTracker('fiches', () => now);
  tracker.start(100);

  // Avant la première fiche complétée
  const initial = tracker.getSnapshot();
  assert.equal(initial.ratePerSec, null);
  assert.equal(initial.etaSeconds, null);
  assert.equal(initial.remainingItems, 100);

  // 10 fiches traitées en 5 secondes => 2 fiches/s, 90 restantes => 45 s
  now += 5000;
  tracker.update(10);
  const mid = tracker.getSnapshot();
  assert.ok(mid.ratePerSec !== null);
  assert.ok(Math.abs((mid.ratePerSec ?? 0) - 2) < 0.01);
  assert.ok(Math.abs((mid.etaSeconds ?? 0) - 45) < 0.2);
  assert.equal(mid.remainingItems, 90);
});

test('ProgressTracker excludes pause duration from active elapsed time and speed', () => {
  let now = 10_000;
  const tracker = new ProgressTracker('fiches', () => now);
  tracker.start(50);

  now += 5000;
  tracker.update(10); // 2 items/s

  tracker.pause();
  now += 60_000; // 1 minute en pause ne doit pas fausser la vitesse
  tracker.resume();

  now += 5000;
  tracker.update(20); // toujours 2 items/s actifs sur 10s actives
  const snap = tracker.getSnapshot();
  assert.equal(snap.elapsedMs, 10_000);
  assert.ok(Math.abs((snap.ratePerSec ?? 0) - 2) < 0.01);
  assert.ok(Math.abs((snap.etaSeconds ?? 0) - 15) < 0.2);
});

test('ProgressTracker adapts to recent speed changes via sliding window', () => {
  let now = 0;
  const tracker = new ProgressTracker('liens', () => now, 10_000);
  tracker.start(100);

  // Départ lent : 2 liens en 10s (0.2/s)
  now += 10_000;
  tracker.update(2);

  // Puis accélération forte sur les 10s suivantes : +20 liens (2/s dans la fenêtre)
  now += 10_000;
  tracker.update(22);

  const snap = tracker.getSnapshot();
  // La vitesse effective (pondérée fenêtre récente) doit être nettement supérieure à 1.1/s
  assert.ok((snap.ratePerSec ?? 0) > 1.3);
  assert.equal(snap.remainingItems, 78);
});

test('formatDurationFr and formatSpeedFr format seconds, minutes, hours, and days cleanly', () => {
  assert.equal(formatDurationFr(null), 'Calcul...');
  assert.equal(formatDurationFr(0), '0 s');
  assert.equal(formatDurationFr(0.4), '< 1 s');
  assert.equal(formatDurationFr(42), '42 s');
  assert.equal(formatDurationFr(125), '2 min 05 s');
  assert.equal(formatDurationFr(3720), '1 h 02 min');
  assert.equal(formatDurationFr(90060), '1 j 1 h 01 min');

  assert.equal(formatSpeedFr(null, 'fiches'), '—');
  assert.equal(formatSpeedFr(250, 'lignes'), '250 lignes/s');
  assert.equal(formatSpeedFr(2.45, 'fiches'), '2,5 fiches/s');
  assert.equal(formatSpeedFr(0.25, 'fiches'), '15,0 fiches/min');
});
