/**
 * Shown by Next the instant this route is navigated to, before its code and
 * data arrive (Design Plan 1, decision 5). Shaped like the screen, so nothing
 * jumps and the page is never blank.
 */
import { CardStackSkeleton } from '@/components/ui/skeleton-screens';

export default function Loading() {
  return <CardStackSkeleton narrow label="Loading the small item" />;
}
