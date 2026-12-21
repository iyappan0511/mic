/**
 * Deliberately dependency-free navigation: App.tsx holds one Route value
 * in state and renders the matching screen. No deep links — a link must
 * never be able to start mic/camera/listening; all require explicit
 * in-app taps.
 *
 * Locked builds (APP_ROLE 'sender' | 'receiver', see config.ts): the
 * welcome route renders that app's screen directly and no route to the
 * other role is ever offered. 'settings' is rendered inline by the
 * sender/receiver/welcome screens, so it needs no route here.
 */
export type Route =
  | {name: 'welcome'}
  | {name: 'pairing'}
  | {name: 'sender'}
  | {name: 'receiver'; initialCode?: string}
  | {name: 'devices'};

export type Navigate = (route: Route) => void;
