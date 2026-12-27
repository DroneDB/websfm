/**
 * What a photo's mask was when a step ran: its content hash, or null for no mask. A mask
 * whose hash is not known yet (still being read, or from before hashes were kept) keys as
 * present. Depth maps and descriptors made under another mask are not the same.
 * @param {{ maskHash?: string|null, mask?: object|null, hasMaskRecord?: boolean }} img
 * @returns {string|null}
 */
export const maskKeyOf = (img) => img.maskHash ?? (img.mask || img.hasMaskRecord ? 'mask' : null)
