"""Sparse luminosity ordered octree.

Node keys are strings: "r" is the root and each further character is the child
octant 0-7 (bit 0 = +x, bit 1 = +y, bit 2 = +z).  Every node stores the
``capacity`` most luminous objects in its cube that no ancestor took; the rest
are pushed down.  A view from far away therefore only needs shallow nodes.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

# Fixed extents keep node keys stable between builds, so caches stay valid.
LAYER_HALF_SIZE = {
    "stars": float(2**17),  # 131 kpc: the Milky Way and its satellites
    "extended": float(2**34),  # 17 Gpc: the observable universe
    # Stars with no measured distance: directions on a sphere of SKY_RADIUS_PC around the Sun,
    # with apparent magnitude in place of absolute (at 10 pc the two are equal).
    "sky": 16.0,
}
SKY_RADIUS_PC = 10.0
MAX_DEPTH = 40


def key_bounds(key: str, root_half: float):
    c = np.zeros(3)
    h = root_half
    for ch in key[1:]:
        d = int(ch)
        h /= 2.0
        c += np.array([h if d & 1 else -h, h if d & 2 else -h, h if d & 4 else -h])
    return c, h


def octant(xyz: np.ndarray, center: np.ndarray) -> np.ndarray:
    return (
        (xyz[:, 0] >= center[0]).astype(np.int8)
        | ((xyz[:, 1] >= center[1]).astype(np.int8) << 1)
        | ((xyz[:, 2] >= center[2]).astype(np.int8) << 2)
    )


def child_center(center: np.ndarray, half: float, d: int) -> np.ndarray:
    q = half / 2.0
    return center + np.array([q if d & 1 else -q, q if d & 2 else -q, q if d & 4 else -q])


@dataclass
class Node:
    key: str
    center: np.ndarray
    half: float
    rows: np.ndarray  # indices into the shard's arrays, brightest first
    children: dict[int, "Node"] = field(default_factory=dict)
    # Filled while encoding (post order):
    subtree_count: int = 0
    subtree_min_absmag: float = np.inf
    hash: bytes = b""

    @property
    def level(self) -> int:
        return len(self.key) - 1


def select_brightest(absmag: np.ndarray, idx: np.ndarray, capacity: int):
    """Split idx into (brightest `capacity` sorted bright first, the rest)."""
    if len(idx) <= capacity:
        order = np.argsort(absmag[idx], kind="stable")
        return idx[order], idx[:0]
    part = np.argpartition(absmag[idx], capacity - 1)
    top, rest = idx[part[:capacity]], idx[part[capacity:]]
    top = top[np.argsort(absmag[top], kind="stable")]
    return top, rest


def build_subtree(
    xyz: np.ndarray, absmag: np.ndarray, idx: np.ndarray, key: str, center: np.ndarray, half: float, capacity: int
) -> Node:
    root = Node(key, center, half, idx[:0])
    stack = [(root, idx)]
    while stack:
        node, rows = stack.pop()
        if node.level >= MAX_DEPTH:
            node.rows = rows[np.argsort(absmag[rows], kind="stable")]
            continue
        node.rows, rest = select_brightest(absmag, rows, capacity)
        if len(rest) == 0:
            continue
        oct_ = octant(xyz[rest], node.center)
        for d in range(8):
            sub = rest[oct_ == d]
            if len(sub) == 0:
                continue
            child = Node(node.key + str(d), child_center(node.center, node.half, d), node.half / 2.0, sub[:0])
            node.children[d] = child
            stack.append((child, sub))
    return root


def iter_post_order(root: Node):
    stack = [(root, False)]
    while stack:
        node, seen = stack.pop()
        if seen:
            yield node
            continue
        stack.append((node, True))
        for d in sorted(node.children, reverse=True):
            stack.append((node.children[d], False))
