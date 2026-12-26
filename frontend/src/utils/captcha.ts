import type { CaptchaVendor, PublicCaptchaProvider } from '../api/types'

export function publicCaptchaList(
  captcha:
    | {
        providers?: PublicCaptchaProvider[]
        provider?: string
        site_key?: string
      }
    | undefined,
): PublicCaptchaProvider[] {
  if (captcha?.providers?.length) {
    return captcha.providers.filter((p) => Boolean(p.site_key))
  }
  if (captcha?.provider && captcha.provider !== 'none' && captcha.site_key) {
    return [{ provider: captcha.provider as CaptchaVendor, site_key: captcha.site_key }]
  }
  return []
}
