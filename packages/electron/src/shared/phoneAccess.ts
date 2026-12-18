export type PhoneAction = 'status' | 'login' | 'enable' | 'disable' | 'token';
export interface PhoneStatus {
  workspace: string;
  state: 'signedOut' | 'off' | 'on' | 'blocked' | 'unavailable';
  configured: boolean;
  origin?: string;
}
