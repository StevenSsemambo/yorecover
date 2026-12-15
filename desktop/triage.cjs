'use strict';
// Tells apart "software can fix this" from "the hardware is dead or dying". Nothing here touches a drive: it reads
// what the drive reports and what the health check and write test found, and says in plain words what is likely going
// on and what to do. It is deliberately cautious: "likely" only where the evidence is strong, and it never tells
// someone their drive is certainly dead.

const MIB = 1024 * 1024;

const WHAT_TO_DO = [
  'Try another USB port on the computer itself (not a hub or front panel), another cable or card reader, and another computer. A bad port or reader looks exactly like a bad drive.',
  'If the files matter, stop using the drive. Every attempt can make a failing chip worse. A data-recovery lab can sometimes read the chip directly; it costs money and success is not certain.',
  'If nothing matters on it, replace it. A drive that fails like this cannot be repaired by any software.',
];

/** What the drive says about itself in the drive list. { size, name, usb, removable } */
function classifyDrive(d) {
  if (!d || !(d.removable || d.usb)) return null;
  if (!d.size || d.size < 1 * MIB) {
    return { level: 'likely', headline: 'This drive reports no capacity', lines: ['The computer can see a drive is plugged in but it reports a size of zero. This usually means its controller chip has failed or is stuck in a safe mode, so the memory cannot be reached. Software cannot fix this.'], steps: WHAT_TO_DO };
  }
  if (d.size < 64 * MIB) {
    return { level: 'likely', headline: `This drive reports only ${(d.size / MIB).toFixed(0)} MB`, lines: [`A flash disk or memory card that suddenly reports a tiny size such as ${(d.size / MIB).toFixed(0)} MB has usually lost contact with its memory chip (its controller has fallen back to a safe mode). The files are still in the chip, but software cannot reach them.`], steps: WHAT_TO_DO };
  }
  return null;
}

/** The read check: { verdict, checked, failed, partial, mbps } from repair.healthCheck. */
function classifyHealth(h) {
  if (!h) return null;
  const bad = (h.failed || 0) + (h.partial || 0);
  if (h.checked && h.failed === h.checked) {
    return { level: 'likely', headline: 'Nothing on this drive could be read', lines: [`Every one of the ${h.checked} places we tried to read failed. The drive is connected, but its memory cannot be read at all. That points to a dead controller, a broken connection inside the drive, or a bad port.`], steps: WHAT_TO_DO };
  }
  if (h.verdict === 'failing') {
    return { level: 'likely', headline: 'This drive is failing', lines: [`${bad} of ${h.checked} places did not answer. A drive that fails in many places is wearing out or damaged. Erasing and setting it up again will not make the memory good again.`], steps: WHAT_TO_DO };
  }
  if (h.verdict === 'doubtful') {
    return { level: 'maybe', headline: 'This drive may be wearing out', lines: [bad > 0 ? `A few places (${bad} of ${h.checked}) did not answer.` : `It reads very slowly (about ${h.mbps} MB per second).`, 'Software fixes can still work, but do not trust it with the only copy of anything.'], steps: [] };
  }
  return null;
}

/** The write-and-read test result from repair.capacityTest. */
function classifyTest(t) {
  if (!t || t.passed) return null;
  if (t.writeError && t.written < t.blocks) {
    return { level: 'likely', headline: 'The drive stopped accepting data', lines: ['After taking some data the drive refused to store more. Worn flash drives often switch themselves to read-only for good as a last protection. This is a hardware limit, not a setting.'], steps: WHAT_TO_DO };
  }
  return null;
}

/** Combines every signal into the single message the screen shows. */
function combine(...parts) {
  const real = parts.filter(Boolean);
  if (!real.length) return { level: 'none', headline: '', lines: [], steps: [] };
  const order = { likely: 2, maybe: 1 };
  real.sort((a, b) => order[b.level] - order[a.level]);
  return real[0];
}

module.exports = { classifyDrive, classifyHealth, classifyTest, combine, WHAT_TO_DO };
