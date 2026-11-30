import { bounded, type Session } from '@digi/test-support';

export { bounded };

export const rpc = <T>(session: Session, method: string, params?: Record<string, unknown>) =>
  bounded(() => session.client.call<T>(method, params));
