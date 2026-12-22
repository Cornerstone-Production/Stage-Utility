// The saved "active service types" list after one switch is flipped.
// An empty list means every type Planning Center lists is active. The saved
// list can also hold ids Planning Center no longer lists, so "all on" is a
// question about the types it DOES list, never about the list's length.
// Never holds an id twice, whatever it was handed.
export function nextAllowedTypes(
  allowed: readonly string[],
  listed: readonly { id: string }[],
  id: string,
  checked: boolean,
): string[] {
  if (allowed.length === 0) {
    return checked ? [] : listed.map((st) => st.id).filter((sid) => sid !== id);
  }
  if (!checked) return [...new Set(allowed.filter((sid) => sid !== id))];
  const next = [...new Set([...allowed, id])];
  return listed.every((st) => next.includes(st.id)) ? [] : next;
}
