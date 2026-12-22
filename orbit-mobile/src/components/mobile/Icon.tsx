import type { SVGProps } from 'react';

export type MobileIconName =
  | 'add_to_home_screen'
  | 'arrow_upward'
  | 'auto_awesome'
  | 'camera'
  | 'check'
  | 'chevron_right'
  | 'close'
  | 'cloud_sync'
  | 'dark_mode'
  | 'deployed_code'
  | 'folder_open'
  | 'format_list_bulleted'
  | 'graphic_equalizer'
  | 'link'
  | 'logout'
  | 'menu'
  | 'menu_book'
  | 'more_horiz'
  | 'notifications'
  | 'pause'
  | 'photo_library'
  | 'play_arrow'
  | 'rate_review'
  | 'refresh'
  | 'restart_alt'
  | 'rocket_launch'
  | 'search'
  | 'settings'
  | 'tab'
  | 'task_alt'
  | 'terminal'
  | 'volume_up'
  | 'x';

const iconPaths: Record<MobileIconName, string[]> = {
  add_to_home_screen: ['M7 3H5a2 2 0 00-2 2v14a2 2 0 002 2h8a2 2 0 002-2v-2', 'M9 18h2', 'M14 4h7v7', 'M21 4l-9 9'],
  arrow_upward: ['M12 19V5', 'M5 12l7-7 7 7'],
  auto_awesome: ['M12 3l1.6 5.1L19 10l-5.4 1.9L12 17l-1.6-5.1L5 10l5.4-1.9L12 3z', 'M5 4l.7 2.1L8 7l-2.3.9L5 10l-.7-2.1L2 7l2.3-.9L5 4z', 'M19 14l.8 2.2L22 17l-2.2.8L19 20l-.8-2.2L16 17l2.2-.8L19 14z'],
  camera: ['M4 7h3l1.5-2h7L17 7h3a2 2 0 012 2v8a2 2 0 01-2 2H4a2 2 0 01-2-2V9a2 2 0 012-2z', 'M12 16a4 4 0 100-8 4 4 0 000 8z'],
  check: ['M5 12.5l4.2 4.2L19 7'],
  chevron_right: ['M9 5l7 7-7 7'],
  close: ['M18 6L6 18', 'M6 6l12 12'],
  cloud_sync: ['M7 18H6a4 4 0 01-.4-8A6.5 6.5 0 0118 8.5a4.5 4.5 0 01-.5 9', 'M9 15l-2 3 3 1', 'M15 9l2-3-3-1'],
  dark_mode: ['M20 15.2A8.5 8.5 0 018.8 4a8.5 8.5 0 1011.2 11.2z'],
  deployed_code: ['M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z', 'M4.5 7.8L12 12l7.5-4.2', 'M12 12v9'],
  folder_open: ['M3 7a2 2 0 012-2h5l2 2h7a2 2 0 012 2v1H3V7z', 'M3 10h18l-2 8a2 2 0 01-2 1.5H5A2 2 0 013 18v-8z'],
  format_list_bulleted: ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  graphic_equalizer: ['M4 14v-4', 'M8 18V6', 'M12 15V9', 'M16 19V5', 'M20 14v-4'],
  link: ['M10 13a5 5 0 007.5.5l2-2a5 5 0 00-7-7l-1.1 1.1', 'M14 11a5 5 0 00-7.5-.5l-2 2a5 5 0 007 7l1.1-1.1'],
  logout: ['M10 5H5a2 2 0 00-2 2v10a2 2 0 002 2h5', 'M14 8l4 4-4 4', 'M18 12H9'],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
  menu_book: ['M4 5.5A3.5 3.5 0 017.5 4H11v15H7.5A3.5 3.5 0 004 20.5v-15z', 'M20 5.5A3.5 3.5 0 0016.5 4H13v15h3.5a3.5 3.5 0 013.5 1.5v-15z'],
  more_horiz: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  notifications: ['M18 8a6 6 0 00-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9', 'M10 21h4'],
  pause: ['M8 5v14', 'M16 5v14'],
  photo_library: ['M4 5h13a2 2 0 012 2v12H4a2 2 0 01-2-2V7a2 2 0 012-2z', 'M6 2h13a3 3 0 013 3v12', 'M5 15l3.5-3.5 3 3L14 12l4 4', 'M15.5 9h.01'],
  play_arrow: ['M8 5l11 7-11 7V5z'],
  rate_review: ['M4 5a2 2 0 012-2h12a2 2 0 012 2v9a2 2 0 01-2 2H9l-5 4V5z', 'M8 7h8', 'M8 11h5'],
  refresh: ['M20 6v5h-5', 'M18.5 16a8 8 0 10-1-9L20 11'],
  restart_alt: ['M12 3v4', 'M8.5 5A8 8 0 1020 12', 'M12 3l3 3-3 3'],
  rocket_launch: ['M13.5 4.5C16 2 19 2 20 2s0 3-2.5 5.5L12 13l-4-4 5.5-4.5z', 'M9 15l-3 3', 'M7 11l-3 1 2-4 3 3z', 'M13 17l1 3 4-2-3-3z', 'M15 7.5h.01'],
  search: ['M11 18a7 7 0 100-14 7 7 0 000 14z', 'M20 20l-4.5-4.5'],
  settings: ['M12 15a3 3 0 100-6 3 3 0 000 6z', 'M19.4 15a1.6 1.6 0 00.3 1.8l.1.1a2 2 0 01-2.8 2.8l-.1-.1a1.6 1.6 0 00-1.8-.3 1.6 1.6 0 00-1 1.5V21a2 2 0 01-4 0v-.2a1.6 1.6 0 00-1-1.5 1.6 1.6 0 00-1.8.3l-.1.1a2 2 0 01-2.8-2.8l.1-.1a1.6 1.6 0 00.3-1.8 1.6 1.6 0 00-1.5-1H3a2 2 0 010-4h.2a1.6 1.6 0 001.5-1 1.6 1.6 0 00-.3-1.8l-.1-.1a2 2 0 012.8-2.8l.1.1a1.6 1.6 0 001.8.3 1.6 1.6 0 001-1.5V3a2 2 0 014 0v.2a1.6 1.6 0 001 1.5 1.6 1.6 0 001.8-.3l.1-.1a2 2 0 012.8 2.8l-.1.1a1.6 1.6 0 00-.3 1.8 1.6 1.6 0 001.5 1h.2a2 2 0 010 4h-.2a1.6 1.6 0 00-1.5 1z'],
  tab: ['M4 5h16a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2V7a2 2 0 012-2z', 'M2 9h20', 'M8 5v4'],
  task_alt: ['M12 22a10 10 0 119-14', 'M8 12l3 3 9-9'],
  terminal: ['M4 7l5 5-5 5', 'M11 17h9'],
  volume_up: ['M5 10v4h4l5 4V6l-5 4H5z', 'M17 9a4 4 0 010 6', 'M19.5 6.5a8 8 0 010 11'],
  x: ['M18 6L6 18', 'M6 6l12 12'],
};

interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: MobileIconName;
  size?: number;
  filled?: boolean;
}

export function Icon({ name, size = 20, filled = false, ...props }: IconProps) {
  const fill = filled ? 'currentColor' : 'none';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={fill}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {iconPaths[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
