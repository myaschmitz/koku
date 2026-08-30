// Next.js resolves the real "server-only" package during a build; vitest needs
// a no-op stand-in so server modules can be imported in node tests.
export {};
