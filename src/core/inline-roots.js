export function coalesceUiRoots(rawRoots) {
    const connected = [];
    for (let i = 0; i < rawRoots.length; i++) {
      const el = rawRoots[i];
      if (!el || !el.isConnected) continue;
      if (el.tagName === 'BODY') return [el];
      connected.push(el);
    }
    if (connected.length <= 1) return connected;

    const dedup = (list) => {
      const set = new Set(list);
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        let p = el.parentElement;
        let covered = false;
        while (p) {
          if (set.has(p)) { covered = true; break; }
          p = p.parentElement;
        }
        if (!covered) out.push(el);
      }
      return out;
    };

    let roots = dedup(connected);
    if (roots.length <= 4) return roots;

    // Collapse sibling bursts (e.g. 200+ mounted/filtered catalog cards) up to shared parent containers
    for (let pass = 0; pass < 2 && roots.length > 4; pass++) {
      const counts = new Map();
      for (let i = 0; i < roots.length; i++) {
        const p = roots[i].parentElement;
        if (p && p.isConnected) counts.set(p, (counts.get(p) || 0) + 1);
      }
      const next = [];
      const promoted = new Set();
      for (let i = 0; i < roots.length; i++) {
        const p = roots[i].parentElement;
        if (p && counts.get(p) >= 3) {
          if (!promoted.has(p)) {
            promoted.add(p);
            next.push(p);
          }
        } else {
          next.push(roots[i]);
        }
      }
      if (promoted.size === 0) break;
      roots = dedup(next);
    }

    if (roots.length > 8) {
      // Compute Lowest Common Ancestor (LCA) of the burst so a localized chart/table update
      // stays scoped to its container instead of rescanning the entire `document.body`!
      const chain = [];
      const chainIdx = new Map();
      for (let p = roots[0]; p && p.nodeType === 1; p = p.parentElement) {
        chainIdx.set(p, chain.length);
        chain.push(p);
      }
      let lcaIdx = 0;
      for (let i = 1; i < roots.length && lcaIdx < chain.length - 1; i++) {
        let cur = roots[i];
        while (cur && cur.nodeType === 1) {
          const hit = chainIdx.get(cur);
          if (hit !== undefined) {
            if (hit > lcaIdx) lcaIdx = hit;
            break;
          }
          cur = cur.parentElement;
        }
      }
      const lca = chain[lcaIdx];
      if (lca && lca.isConnected) return [lca];
      const body = roots[0].ownerDocument && roots[0].ownerDocument.body;
      return body && body.isConnected ? [body] : roots.slice(0, 8);
    }
    return roots;
}
