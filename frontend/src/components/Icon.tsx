import {
  Activity,
  AlertTriangle,
  AudioLines,
  Bell,
  Bluetooth,
  Bookmark,
  Bot,
  Check,
  Clock3,
  Cpu,
  Eye,
  FlaskConical,
  HardDrive,
  Headphones,
  Info,
  LayoutDashboard,
  Lock,
  Map,
  MemoryStick,
  Menu,
  Music,
  Palette,
  Pause,
  Play,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Server,
  Settings2,
  ShieldCheck,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Speaker,
  Square,
  Terminal,
  Thermometer,
  Trash2,
  Unplug,
  Upload,
  Volume2,
  Wifi,
  X,
  type LucideIcon,
} from "lucide-react";
import type { IconName } from "../lib/nav";

export type Extra =
  | "refresh"
  | "menu"
  | "close"
  | "lock"
  | "shield"
  | "alert"
  | "check"
  | "flask"
  | "eye"
  | "server"
  | "info"
  | "play"
  | "pause"
  | "stop"
  | "previous"
  | "next"
  | "unplug"
  | "volume"
  | "cpu"
  | "wifi"
  | "bluetooth"
  | "settings"
  | "search"
  | "bell"
  | "speaker"
  | "upload"
  | "trash"
  | "headphones"
  | "hard-drive"
  | "thermometer"
  | "memory"
  | "rotate-ccw";

export type IconId = IconName | Extra;

const LUCIDE_ICONS: Record<IconId, LucideIcon> = {
  grid: LayoutDashboard,
  sliders: SlidersHorizontal,
  palette: Palette,
  clock: Clock3,
  music: Music,
  "audio-lines": AudioLines,
  sparkles: Sparkles,
  bot: Bot,
  send: Send,
  puzzle: Puzzle,
  activity: Activity,
  terminal: Terminal,
  bookmark: Bookmark,
  link: Wifi,
  map: Map,
  refresh: RefreshCw,
  menu: Menu,
  close: X,
  lock: Lock,
  shield: ShieldCheck,
  alert: AlertTriangle,
  check: Check,
  flask: FlaskConical,
  eye: Eye,
  server: Server,
  info: Info,
  play: Play,
  pause: Pause,
  stop: Square,
  previous: SkipBack,
  next: SkipForward,
  unplug: Unplug,
  volume: Volume2,
  cpu: Cpu,
  wifi: Wifi,
  bluetooth: Bluetooth,
  settings: Settings2,
  search: Search,
  bell: Bell,
  speaker: Speaker,
  upload: Upload,
  trash: Trash2,
  headphones: Headphones,
  "hard-drive": HardDrive,
  thermometer: Thermometer,
  memory: MemoryStick,
  "rotate-ccw": RotateCcw,
};

export function Icon({
  name,
  size = 18,
  className,
}: {
  name: IconId;
  size?: number;
  className?: string;
}) {
  const Component = LUCIDE_ICONS[name] ?? Info;
  return (
    <Component
      size={size}
      strokeWidth={1.85}
      className={className}
      aria-hidden="true"
    />
  );
}
