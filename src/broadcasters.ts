export interface StreamSet {
  MAIN: string;
  BACKUP: string;
}

export interface Broadcaster {
  id: string;
  name: string;
  streams: StreamSet;
}

export const DEFAULT_BROADCASTERS: Broadcaster[] = [
  {
    id: 'eda',
    name: 'Eda',
    streams: {
      MAIN: 'http://46.20.4.27:1935/rd7live/eda/playlist.m3u8',
      BACKUP: 'http://195.201.107.79:1935/eda/kaan/playlist.m3u8',
    },
  },
  {
    id: 'golge',
    name: 'Gölge',
    streams: {
      MAIN: 'http://46.20.4.27:1935/rd7live/golge/playlist.m3u8',
      BACKUP: 'http://195.201.107.79:1935/golge/golgelive/playlist.m3u8',
    },
  },
  {
    id: 'venhar',
    name: 'Venhar',
    streams: {
      MAIN: 'http://46.20.4.27:1935/rd7live/venhar/playlist.m3u8',
      BACKUP: 'http://46.20.4.27:1935/rd7live/venhar/playlist.m3u8',
    },
  },
];
