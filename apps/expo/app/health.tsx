import { HEALTH_AREA_LABEL } from '../components/app-frame';
import { LaterScreen } from '../components/later-screen';

export default function HealthRoute() {
  return <LaterScreen name="HealthScreen" title={HEALTH_AREA_LABEL} />;
}
