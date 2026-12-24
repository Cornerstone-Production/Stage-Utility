// join-with-and.ts — "a" / "a and b" / "a, b and c": the house style every
// list-of-names sentence in the app reads in, no Oxford comma.
//
// Three private copies of this exact join (automation-section.tsx's
// joinWithAnd, bar-editor.tsx's nameList, and cards.tsx's theList one
// step removed — see its own wrapper) drifted into being independently. One
// exported helper, so a fourth caller reaches for this rather than writing a
// fourth copy. It lives in main/services/plural.ts, so the server's sentences
// read the same way.

export { joinWithAnd } from "@main/services/plural";
