const SENSITIVE_LOG_KEY = /^sig$|password|passwd|pwd|secret|token|authorization|cookie|api[-_]?key|access[-_]?key|session|sign(?:ature)?|auth[_-]?key|x-amz-(?:credential|signature)|密码|令牌|密钥|口令|凭证/i

/** Keep image and page URLs readable in logs while hiding credentials in query strings. */
export function redactLogUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.username) parsed.username = '******'
    if (parsed.password) parsed.password = '******'
    for (const name of parsed.searchParams.keys()) if (SENSITIVE_LOG_KEY.test(name)) parsed.searchParams.set(name, '******')
    return parsed.toString()
  } catch {
    return url.replace(/((?:password|token|secret|api[-_]?key|密码|令牌|密钥)=)[^&#]*/gi, '$1******')
  }
}
