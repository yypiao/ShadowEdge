import { useEffect, useState } from 'react';
import type { ClashVergeNode } from '@shadowedge/core';
import { toastError } from '../store.js';

export function useClashVergeNodes(): { nodes: ClashVergeNode[]; loading: boolean } {
  const [nodes, setNodes] = useState<ClashVergeNode[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    void window.shadowedge.api['clashVerge:listNodes'](undefined)
      .then((items) => { if (active) setNodes(items); })
      .catch((error: unknown) => {
        // Clash 未安装或未同步订阅不阻止普通代理环境的创建和编辑。
        if (active) toastError(error);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  return { nodes, loading };
}
