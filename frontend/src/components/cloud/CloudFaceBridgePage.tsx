// P2 RED stub: real CloudFaceBridgePage UI is implemented in the GREEN commit.
import type { Firestore } from 'firebase/firestore';

export interface CloudFaceBridgePageProps {
  db: Firestore;
  leaseEpoch: number;
  identityKey: string;
  onNavigationStateChange?: (identityKey: string, state: 'recovering' | 'revoked' | 'resolved') => void;
}

export function CloudFaceBridgePage(_props: CloudFaceBridgePageProps) {
  return <section className="cloud-face-bridge" aria-label="刷臉平板" />;
}

export default CloudFaceBridgePage;
