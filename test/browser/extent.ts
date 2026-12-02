/**
 * 出图里模型占了画面的哪一块：不透明像素的外接框，按画面宽高归一化到 0–1。
 * 用来检查取景：贴到画面边缘说明被裁了，外接框太小说明取景过大。
 */
export async function imageExtent(blob: Blob) {
  const bitmap = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')!
  context.drawImage(bitmap, 0, 0)
  const { data, width, height } = context.getImageData(0, 0, bitmap.width, bitmap.height)
  let left = width, top = height, right = -1, bottom = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3]! === 0) continue
      if (x < left) left = x
      if (x > right) right = x
      if (y < top) top = y
      if (y > bottom) bottom = y
    }
  }
  if (right < 0) return { left: 0, top: 0, right: 0, bottom: 0, span: 0 }
  const box = { left: left / width, top: top / height, right: (right + 1) / width, bottom: (bottom + 1) / height }
  return { ...box, span: Math.max(box.right - box.left, box.bottom - box.top) }
}
