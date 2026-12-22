// Prototype surface routing (issue #147).
//
// The app has no router; main.tsx checks this helper so /prototypes stays
// a standalone fake-data surface with no auth, no session wiring, and no
// link from production navigation. Only the exact path and its children
// match — lookalikes such as /prototype must keep showing the real app.

export function isPrototypePath(pathname: string): boolean {
  return pathname === '/prototypes' || pathname.startsWith('/prototypes/');
}
