import { useEffect, useState, type ComponentType } from 'react';
import type { ViewfinderProps } from '@tallyui/components';

// Web keeps TallyUI's viewfinder, which also displays the browser's denial.
export const NativeViewfinder: ComponentType<ViewfinderProps> | undefined = undefined;

type CameraPermission = { granted: boolean; request: () => void };
// Some browsers report prompt again after the user answered, or once the tracks stop. Asked once, the page doesn't
// explain again: the viewfinder's own request brings the browser's prompt back.
let requested = false;

export function useNativeCameraPermission(): CameraPermission | undefined {
  const [permission, setPermission] = useState<CameraPermission>();
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.permissions) return;
    let active = true;
    let pending = false;
    let status: PermissionStatus | undefined;

    async function request() {
      if (pending || !active) return;
      pending = true;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true });
        for (const track of stream.getTracks()) track.stop();
      } catch { /* The viewfinder reports a refused request. */ }
      pending = false;
      if (!active) return;
      requested = true;
      setPermission({ granted: true, request });
    }

    function onChange() {
      setPermission({ granted: requested || status?.state !== 'prompt', request });
    }

    async function query() {
      try {
        const answer = await navigator.permissions.query({ name: 'camera' });
        if (!active) return;
        status = answer;
        status.addEventListener('change', onChange);
        setPermission({ granted: requested || status.state !== 'prompt', request });
      } catch { /* Browsers without camera permission queries ask in the viewfinder. */ }
    }
    void query();
    return () => {
      active = false;
      status?.removeEventListener('change', onChange);
    };
  }, []);
  return permission;
}
