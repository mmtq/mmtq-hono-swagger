/** The schema of a body that is only known by its content type. */
export function contentTypeSchema(contentType: string): any {
  if (/json$/.test(contentType)) return {};
  if (/^multipart\/|x-www-form-urlencoded$/.test(contentType)) return { type: 'object' };
  if (/^text\/|xml$/.test(contentType)) return { type: 'string' };
  return { type: 'string', format: 'binary' };
}
