// Sorting for the list of recovered files. Pure functions, so they are tested in Node.
//
// "Date" means when a Recycle Bin file was DELETED (the bin records it), and for every other file when it was last
// MODIFIED. NTFS and FAT do not keep a deletion time for files deleted any other way, so the modified date is the
// closest thing there is. Files with no date at all always go last, whichever way the list is sorted.

export const SORT_MODES = ['found', 'newest', 'oldest', 'name', 'size'];

/** { date: Date, kind: 'deleted' | 'modified' } or null. */
export function itemDate(it) {
  const del = it.ent && it.ent.recycle && it.ent.recycle.deletedAt;
  if (del instanceof Date && Number.isFinite(del.getTime())) return { date: del, kind: 'deleted' };
  if (it.mtime instanceof Date && Number.isFinite(it.mtime.getTime())) return { date: it.mtime, kind: 'modified' };
  return null;
}

function timeOf(it) {
  if (it._t === undefined) { const d = itemDate(it); it._t = d ? d.date.getTime() : null; }
  return it._t;
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Returns a new array; the input is not changed. 'found' keeps the order the files were found in. */
export function sortItems(list, mode) {
  if (mode === 'newest' || mode === 'oldest') {
    const dir = mode === 'newest' ? -1 : 1;
    return list.slice().sort((a, b) => {
      const x = timeOf(a), y = timeOf(b);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;   // undated files last
      return x === y ? 0 : (x < y ? -dir : dir);
    });
  }
  if (mode === 'name') return list.slice().sort((a, b) => collator.compare(a.name, b.name));
  if (mode === 'size') return list.slice().sort((a, b) => b.size - a.size);
  return list;
}
