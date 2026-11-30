/** Preserve facial detail while bounding enrollment uploads; never leave decode failures pending. */
export async function prepareFaceImage(file: File): Promise<string> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Choose a JPEG, PNG or WebP photo');
  if (!file.size || file.size > 10 * 1024 * 1024) throw new Error('Choose a photo smaller than 10 MB');
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('This photo could not be decoded. Choose another image.'));
      img.src = url;
    });
    if (!image.width || !image.height || image.width * image.height > 40_000_000) throw new Error('Photo dimensions are unsupported; use a smaller image');
    const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Your browser could not prepare the photo');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = canvas.toDataURL('image/jpeg', .92);
    if (result.length > 4_000_000) throw new Error('Prepared photo is too large; crop closer to one face');
    return result;
  } finally { URL.revokeObjectURL(url); }
}
