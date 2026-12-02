import { NextResponse, type NextRequest } from 'next/server';
import { getCmsMode, shouldBlockPathForMode } from '@/lib/cms-mode';

export function proxy(request: NextRequest): NextResponse {
  if (shouldBlockPathForMode(request.nextUrl.pathname, getCmsMode())) {
    return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)'],
};
