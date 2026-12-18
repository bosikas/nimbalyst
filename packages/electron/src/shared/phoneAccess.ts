export interface TrustedPhone { id: string; owner: number; name: string }
export type PhoneAction = 'status' | 'login' | 'enable' | 'disable' | 'token' | 'forget' | { trust: string };
export interface PhoneStatus {
  workspace: string;
  state: 'signedOut' | 'off' | 'on' | 'blocked' | 'unavailable';
  configured: boolean;
  origin?: string;
  trustedPhone?: TrustedPhone;
  phones?: TrustedPhone[];
}
