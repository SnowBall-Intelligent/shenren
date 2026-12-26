// Rust uses char counts (Unicode scalar values), not UTF-16 code units.
export const lengthOf = (value: string) => Array.from(value).length

export function credentialError(username: string, password?: string) {
  if (!username.trim() || lengthOf(username.trim()) > 64) return '用户名需为 1 至 64 个字符'
  if (
    password !== undefined &&
    (!password.trim() || lengthOf(password) < 6 || lengthOf(password) > 128)
  ) {
    return '密码需为 6 至 128 个字符，不能全为空白'
  }
  return ''
}
export function quoteError(content: string, source: string) {
  if (!content.trim() || lengthOf(content.trim()) > 2000) return '言论内容需为 1 至 2000 个字符'
  if (lengthOf(source.trim()) > 500) return '来源不能超过 500 个字符'
  return ''
}

export const avatarHint = '支持 PNG、JPEG、GIF、WebP，文件最大 5 MiB，宽高各不超过 4096 像素'
export const avatarAccept = 'image/png,image/jpeg,image/gif,image/webp'
export function avatarError(file: File) {
  if (file.size > 5 * 1024 * 1024) return '头像文件不能超过 5 MiB'
  if (file.type && !avatarAccept.split(',').includes(file.type))
    return '请选择 PNG、JPEG、GIF 或 WebP 图片'
  return ''
}
