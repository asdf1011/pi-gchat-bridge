# Coding principles

The short list a review judges a change against. Three things, in order of how often they
decide a review.

## Simplicity is highly valued

The simpler of two working designs wins. Not the shorter one — the one with fewer parts, fewer
places to be wrong, and fewer things a reader has to hold in their head at once.

The question to ask is not "is this clever?" but "what would I have to explain to someone
reading this for the first time?". Indirection that earns its place is fine; indirection that
exists because it might be useful later is not.

## Only build what you plan to use imminently

YAGNI. A flag nobody passes, a parameter with one caller, an abstraction with one
implementation, a compatibility shim for a format that has one file — each of those is a
decision made now about a future nobody has visited.

"Imminently" means this change or the next one. If it is not on that horizon, do not write it:
write it when it is, with the knowledge of what actually needed it.

## Brevity is a worthy goal

Fewer lines, less prose, one sentence where three will do. That applies to code, to comments,
to commit messages and to the answer you give at the end of a turn.

Brevity is not terseness: a fact that stops a reader going wrong is worth its line. But a
paragraph explaining what the next line plainly says is not.

---

What these are *not*: a style guide. Names, layout and formatting are the repo's business,
and the compiler and the tests settle most of what is left. These three are the judgement
calls that nothing else decides.
