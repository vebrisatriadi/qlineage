import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { isWorkerPreview, productionRedirect } from './app/lib/site-url';

export function proxy(request: NextRequest) {
  const url = new URL(request.url);
  const target = productionRedirect(url);
  if (target) return NextResponse.redirect(target, 308);

  const response = NextResponse.next();
  if (isWorkerPreview(url.hostname)) response.headers.set('X-Robots-Tag', 'noindex');
  return response;
}

export const config = {
  matcher: '/((?!_next/static|_next/image).*)',
};
