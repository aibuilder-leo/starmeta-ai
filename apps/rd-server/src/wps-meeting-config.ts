import type { WpsPilot } from '@starmeta-ai/contracts/rd';

// Both processes read the same policy. Absence is the normal enabled state.
export function meetingConfig(env: NodeJS.ProcessEnv, pilot: WpsPilot) {
  const value = env.STARMATE_WPS_MEETINGS;
  if (value !== undefined && value !== '0' && value !== '1') throw new Error('invalid_wps_meetings');
  const scope = env.STARMATE_WPS_MEETING_HOSTS;
  const meetingHosts = scope?.split(',').map(item => item.trim());
  if (meetingHosts?.some(id => !id || !pilot.users.some(p => p.userId === id))) throw new Error('invalid_meeting_hosts');
  return { meetings: value !== '0', ...(meetingHosts ? { meetingHosts } : {}) };
}
