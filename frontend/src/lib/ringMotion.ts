export const RING_EFFECTS = [
  { id: "spin", name: "Бег по кругу", help: "Огонёк с хвостом бежит по шести позициям." },
  { id: "breathe", name: "Дыхание", help: "Кольцо плавно переходит между двумя цветами." },
  { id: "rainbow", name: "Радуга", help: "Все цвета по кругу." },
  { id: "wave", name: "Волна", help: "Два цвета перекатываются по кольцу." },
  { id: "blink", name: "Мигание", help: "Два цвета по очереди." },
  { id: "timer", name: "Таймер", help: "Позиции гаснут одна за другой, пока идёт время." },
] as const;

export interface RingAnimation {
  effect: (typeof RING_EFFECTS)[number]["id"];
  color: string;
  second: string;
  percent: number;
  speed: number;
  duration: number;
}

const hex = (value: string) => (/^#[0-9a-f]{6}$/i.test(value) ? value.slice(1).toLowerCase() : "000000");

export function animationQuery(a: RingAnimation): string {
  return `effect=${a.effect}&color=${hex(a.color)}&color2=${hex(a.second)}&brightness=${Math.round(a.percent)}&speed=${a.speed}&duration=${a.duration}`;
}

export async function sendRingAnimation(action: RingAnimation | "stop", request = fetch): Promise<void> {
  const path = action === "stop" ? "/api/rgb/stop" : `/api/rgb/animate?${animationQuery(action)}`;
  let res: Response;
  try {
    res = await request(path, { method: "POST", headers: { "X-ANE-Action": "rgb" }, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error("Колонка не ответила.");
  }
  if (res.status !== 200) {
    const body = (await res.json().catch(() => ({}))) as { message?: unknown };
    throw new Error(typeof body.message === "string" ? body.message.slice(0, 200) : `Бэкенд ответил HTTP ${res.status}.`);
  }
}
