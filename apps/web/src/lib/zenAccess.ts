/**
 * Who is offered Zen: Management and team leaders (the HEAD preset), as on the
 * server (services/zenAccess.ts). Presentation, not protection; the server
 * refuses everybody else, and narrows what a team leader's Zen can read.
 */
export const mayAskZen = (preset: string | null | undefined): boolean => preset === 'MANAGEMENT' || preset === 'HEAD';
