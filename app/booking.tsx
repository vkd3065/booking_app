"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { gradeOf, dropAfter, limitText } from "@/lib/grade";
import ScoreRuler, { GRADE_TEXT } from "./score-ruler";
import AiHelper from "./ai-helper";

type Resource = { id: number; name: string; open_hour: number; close_hour: number; price: number; capacity: number };
type MyReservation = { id: number; slot: string; resource_id: number; party_size: number; is_group: boolean };
type Wait = { id: number; slot: string; resource_id: number };
type Notice = { id: number; kind: string; body: string; created_at: string };
// 확인 창이 떠 있는 동안의 예약 대기 (party: 고른 인원, left: 남은 자리)
type Pending = { slot: string; resourceId: number; ahead: number; expiresAt: number; note: string; party: number; left: number | null };

const HOLD_SECONDS = 60;
function holdUntil() {
  return Date.now() + HOLD_SECONDS * 1000;
}

// 내가 보낸 알림 구분용
const TAB_ID = Math.random().toString(36).slice(2);

// 한국 날짜 (YYYY-MM-DD)
function kstDate(d: Date) {
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
}
function slotOf(day: string, hour: number) {
  return `${day}T${String(hour).padStart(2, "0")}:00:00+09:00`;
}
function sameTime(a: string, b: string) {
  return new Date(a).getTime() === new Date(b).getTime();
}
function label(slot: string) {
  return new Date(slot).toLocaleString("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "numeric",
  });
}

const ERRORS: Record<string, string> = {
  SLOT_TAKEN: "다른 회원이 먼저 예약한 시간입니다. 다른 시간을 선택해 주세요.",
  PAST_SLOT: "이미 지난 시간입니다.",
  CLOSED_HOUR: "운영 시간이 아닙니다.",
  BAD_SLOT: "잘못된 시간입니다.",
  NO_RESOURCE: "예약할 수 없는 대상입니다.",
  LOGIN_REQUIRED: "다시 로그인해 주세요.",
  CANNOT_CANCEL: "취소할 수 없는 예약입니다.",
  TOO_FAR: "등급 기준 예약 가능 기간을 넘는 시간입니다.",
  LIMIT_RESERVATIONS: "동시 예약 가능 건수를 모두 사용 중입니다.",
  SUSPENDED: "점수가 낮아 예약이 제한된 상태입니다.",
  PEAK_LIMIT: "주의 등급은 인기 시간대를 예약할 수 없습니다.",
  WAIT_TURN: "먼저 누른 회원이 아직 결정 중입니다. 그 회원이 취소하면 예약할 수 있습니다.",
  NOT_TAKEN: "지금은 비어 있는 시간입니다. 바로 예약해 주세요.",
  ALREADY_MINE: "본인이 예약한 시간입니다.",
  ALREADY_WAITING: "이미 대기 신청한 시간입니다.",
  WAIT_LIMIT: "대기 신청은 3건까지 가능합니다.",
  CANNOT_PAY: "결제할 수 없는 예약입니다.",
  TOO_EARLY: "예약 시각부터 결제할 수 있습니다.",
  PAY_CLOSED: "이용 시간이 지나 결제할 수 없습니다. 방문 여부는 관리자가 확인합니다.",
  ALREADY_PAID: "이미 결제된 예약입니다.",
  NOT_ENOUGH_SEATS: "남은 자리가 부족합니다. 인원을 줄이거나 다른 시간을 선택해 주세요.",
  BAD_PARTY: "인원을 다시 선택해 주세요.",
};
const won = (n: number) => n.toLocaleString("ko-KR") + "원";

function toMessage(raw: string) {
  const key = Object.keys(ERRORS).find((k) => raw.includes(k));
  return key ? ERRORS[key] : "오류가 발생했습니다: " + raw;
}

export default function Booking({
  userId,
  storeName,
  group,
  resources,
  names,
  score,
  suspendedUntil,
}: {
  userId: string;
  storeName: string;
  group: boolean; // 인원 방식 매장
  resources: Resource[];
  names: Record<number, { name: string; price: number }>;
  score: number;
  suspendedUntil: string | null;
}) {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const grade = gradeOf(score);
  // 1분마다 현재 시간 갱신
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(t);
  }, []);

  const days = useMemo(
    () =>
      Array.from({ length: grade.days || 7 }, (_, i) => kstDate(new Date(now + i * 86400000))),
    [now, grade.days]
  );

  const [resourceId, setResourceId] = useState(resources[0]?.id ?? 0);
  // 보고 있는 주 (오늘부터 7일씩)
  const [weekNo, setWeekNo] = useState(0);
  const week = useMemo(
    () => Array.from({ length: 7 }, (_, i) => kstDate(new Date(now + (weekNo * 7 + i) * 86400000))),
    [now, weekNo]
  );
  const weekKey = week[0];
  const lastWeekNo = Math.ceil(days.length / 7) - 1;
  const [taken, setTaken] = useState<string[]>([]);
  const [held, setHeld] = useState<string[]>([]); // 다른 사람이 결정 중인 시간
  const [peaks, setPeaks] = useState<{ weekday: number; hour: number }[]>([]); // 인기 시간대
  const [mine, setMine] = useState<MyReservation[]>([]);
  const [waits, setWaits] = useState<Wait[]>([]); // 대기 신청
  const waitsRef = useRef<Wait[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]); // 확인 안 한 알림
  const [due, setDue] = useState<MyReservation[]>([]); // 예약 시각이 지나 결제할 예약
  const [paying, setPaying] = useState<MyReservation | null>(null);
  const [busySlot, setBusySlot] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; ok: boolean } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);
  const [left, setLeft] = useState(HOLD_SECONDS);

  const resource = resources.find((r) => r.id === resourceId);

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((text: string, ok = false) => {
    setToast({ text, ok });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4000);
  }, []);

  // 예약된 시간
  const loadTaken = useCallback(async () => {
    if (!resourceId) return;
    // 보고 있는 주 7일치를 한꺼번에 불러옴
    const call = (fn: string) =>
      Promise.all(week.map((d) => supabase.rpc(fn, { p_resource_id: resourceId, p_day: d }))).then((rs) =>
        rs.flatMap((r) => (r.data as string[] | null) ?? [])
      );
    const [t, h] = await Promise.all([call("get_taken_slots"), call("get_held_slots")]);
    setTaken(t);
    setHeld(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supabase, resourceId, weekKey]);

  // 인기 시간대 (자원별)
  useEffect(() => {
    if (!resourceId) return;
    supabase
      .from("peak_hours")
      .select("weekday, hour")
      .eq("resource_id", resourceId)
      .then(({ data }) => setPeaks(data ?? []));
  }, [supabase, resourceId]);
  const weekdayOf = (d: string) => new Date(d + "T12:00:00+09:00").getUTCDay();
  const isPeakAt = (d: string, h: number) => peaks.some((p) => p.weekday === weekdayOf(d) && p.hour === h);

  // 내 예약 (앞으로 올 예약 / 시각이 지나 결제할 예약), 대기 신청, 알림
  // 관리자는 모든 회원의 예약이 조회되므로 내 것만 거름
  const loadMine = useCallback(async () => {
    const nowIso = new Date().toISOString();
    const [res, w, n] = await Promise.all([
      supabase.from("reservations").select("id, slot, resource_id, party_size, is_group").eq("user_id", userId).eq("status", "booked").order("slot"),
      supabase.from("waitlist").select("id, slot, resource_id").eq("user_id", userId).eq("status", "waiting").gt("slot", nowIso).order("slot"),
      supabase
        .from("notices")
        .select("id, kind, body, created_at")
        .is("read_at", null)
        .order("created_at", { ascending: false })
        .limit(10),
    ]);
    setNotices(n.data ?? []);
    const all = res.data ?? [];
    setMine(all.filter((r) => r.slot > nowIso));
    setDue(all.filter((r) => r.slot <= nowIso));
    setWaits(w.data ?? []);
    waitsRef.current = w.data ?? [];
    return all;
  }, [supabase, userId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadTaken();
    const t = setInterval(loadTaken, 20000);
    return () => clearInterval(t);
  }, [loadTaken]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadMine();
  }, [loadMine]);

  // 취소: 대기 해제 → 뒷사람이 예약할 수 있게 알림
  const cancelHold = useCallback(
    async (msg?: string) => {
      const p = pendingRef.current;
      if (!p) return;
      setPending(null);
      await supabase.rpc("release_hold", { p_resource_id: p.resourceId, p_slot: p.slot });
      supabase.channel(`slots-${p.resourceId}`).httpSend("changed", { type: "released", slot: p.slot, from: TAB_ID });
      if (msg) showToast(msg);
    },
    [supabase, showToast]
  );

  // 대기 상태를 실시간 처리에서도 볼 수 있게
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);

  // 인원 방식: 다른 회원이 예약하면 남은 자리와 내 순서를 다시 확인
  const refreshSeats = useCallback(
    async (p: Pending) => {
      const [s, h] = await Promise.all([
        supabase.rpc("seats_left", { p_resource_id: p.resourceId, p_slot: p.slot }),
        supabase.rpc("hold_position", { p_resource_id: p.resourceId, p_slot: p.slot }),
      ]);
      const left = (s.data as number | null) ?? 0;
      if (left <= 0) {
        setPending(null);
        showToast(ERRORS.SLOT_TAKEN);
        return;
      }
      const ahead = (h.data as number | null) ?? 0;
      setPending((cur) =>
        cur && cur.slot === p.slot
          ? {
              ...cur,
              left,
              ahead,
              party: Math.min(cur.party, left),
              note: ahead === 0 ? `남은 자리는 ${left}명입니다. 지금 예약하기를 누르면 예약됩니다.` : cur.note,
            }
          : cur
      );
    },
    [supabase, showToast]
  );

  // Esc로 확인 창 닫기 (대기 취소)
  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelHold();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, cancelHold]);

  // 60초 카운트다운, 끝나면 대기 자동 취소
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => {
      const sec = Math.ceil((pending.expiresAt - Date.now()) / 1000);
      setLeft(Math.max(0, sec));
      if (sec <= 0) cancelHold(`${HOLD_SECONDS}초가 지나 예약 대기가 취소되었습니다.`);
    }, 1000);
    return () => clearInterval(t);
  }, [pending, cancelHold]);

  // 다른 사람이 예약/취소하면 갱신
  useEffect(() => {
    const channel = supabase
      .channel(`slots-${resourceId}`)
      .on("broadcast", { event: "changed" }, ({ payload }) => {
        if (payload?.from === TAB_ID) return;
        loadTaken();
        // 내가 대기하던 시간에 취소가 나왔으면 배정됐는지 확인
        if (
          payload?.type === "canceled" &&
          waitsRef.current.some((w) => w.resource_id === resourceId && sameTime(w.slot, payload.slot))
        ) {
          loadMine().then((all) => {
            if (all.some((r) => r.resource_id === resourceId && sameTime(r.slot, payload.slot))) {
              showToast(`대기 신청한 ${label(payload.slot)} 예약이 배정되었습니다.`, true);
            }
          });
          return;
        }
        const p = pendingRef.current;
        if (p && p.resourceId === resourceId && sameTime(p.slot, payload?.slot)) {
          if (payload?.type === "booked") {
            // 인원 방식은 자리가 남았으면 이어서 예약할 수 있음
            if (group) {
              refreshSeats(p);
              return;
            }
            // 앞사람이 확인함 → 내 대기는 끝
            setPending(null);
            showToast(ERRORS.SLOT_TAKEN);
            return;
          }
          if (payload?.type === "released") {
            // 앞사람이 취소함 → 내 순서 다시 확인
            supabase
              .rpc("hold_position", { p_resource_id: p.resourceId, p_slot: p.slot })
              .then(({ data }) => {
                const ahead = (data as number) ?? 0;
                setPending((cur) =>
                  cur && cur.slot === p.slot
                    ? { ...cur, ahead, note: ahead === 0 ? "먼저 누른 회원이 취소했습니다. 지금 예약하기를 누르면 예약됩니다." : cur.note }
                    : cur
                );
              });
            return;
          }
        }
        // 보고 있는 주면 알림
        if (payload?.type === "booked" && week.includes(kstDate(new Date(payload.slot)))) {
          showToast(`${label(payload.slot)}은 방금 다른 회원이 예약했습니다.`);
        }
      })
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supabase, resourceId, weekKey, loadTaken, loadMine, showToast, group, refreshSeats]);

  // 시간 칸을 누름: 예약 대기 등록 (아직 예약 아님)
  // (AI 도우미가 고른 시간도 같은 길로 들어옴)
  async function hold(slot: string, rid = resourceId) {
    setBusySlot(slot);
    const { data, error } = await supabase.rpc("hold_slot", {
      p_resource_id: rid,
      p_slot: slot,
    });
    setBusySlot(null);
    if (error) {
      showToast(toMessage(error.message));
      loadTaken();
      return;
    }
    const expiresAt = holdUntil();
    supabase.channel(`slots-${rid}`).httpSend("changed", { type: "held", slot, from: TAB_ID });
    // 인원 방식은 남은 자리를 같이 보여 줌
    const seats = group ? await supabase.rpc("seats_left", { p_resource_id: rid, p_slot: slot }) : null;
    setLeft(HOLD_SECONDS);
    setPending({
      slot,
      resourceId: rid,
      ahead: (data as number) ?? 0,
      expiresAt,
      note: "",
      party: 1,
      left: seats ? ((seats.data as number | null) ?? null) : null,
    });
  }

  // 확인: 이때 예약됨 (앞에 대기 중인 사람이 있으면 기다림)
  async function confirmHold() {
    if (!pending) return;
    const p = pending;
    setBusySlot(p.slot);
    const { error } = await supabase.rpc("book_slot", {
      p_resource_id: p.resourceId,
      p_slot: p.slot,
      p_party: p.party,
    });
    setBusySlot(null);
    if (error) {
      if (error.message.includes("WAIT_TURN")) {
        setPending({ ...p, note: ERRORS.WAIT_TURN });
        return;
      }
      // 그사이 자리가 줄었으면 창을 닫지 않고 인원을 줄이게 함
      if (error.message.includes("NOT_ENOUGH_SEATS")) {
        const { data } = await supabase.rpc("seats_left", { p_resource_id: p.resourceId, p_slot: p.slot });
        const left = (data as number | null) ?? 0;
        setPending({ ...p, left, party: Math.max(1, Math.min(p.party, left)), note: `남은 자리가 ${left}명입니다. 인원을 줄여 다시 예약해 주세요.` });
        return;
      }
      await supabase.rpc("release_hold", { p_resource_id: p.resourceId, p_slot: p.slot });
      setPending(null);
      showToast(toMessage(error.message));
    } else {
      setPending(null);
      showToast(`${label(p.slot)}${group ? ` ${p.party}명` : ""} 예약이 완료되었습니다.`, true);
      supabase.channel(`slots-${p.resourceId}`).httpSend("changed", { type: "booked", slot: p.slot, from: TAB_ID });
    }
    loadTaken();
    loadMine();
  }


  async function cancel(r: MyReservation) {
    // 무료 취소 마감이 지났으면 -15점 경고
    const late = now > new Date(r.slot).getTime() - grade.cancelHours * 3600000;
    // 깎인 뒤 등급이 내려가면 달라지는 조건도 같이 안내
    const drop = late ? dropAfter(score, -15) : null;
    const dropMsg = drop
      ? `\n\n취소하면 ${Math.max(0, score - 15)}점이 되어 ${drop.name} 등급으로 내려갑니다.\n(${limitText(drop)})`
      : "";
    const msg = late
      ? `${label(r.slot)} 예약은 무료 취소 마감(${grade.cancelHours}시간 전)이 지났습니다.\n지금 취소하면 신용 점수 15점이 차감됩니다.${dropMsg}\n\n그래도 취소하시겠습니까?`
      : `${label(r.slot)} 예약을 취소하시겠습니까?`;
    if (!confirm(msg)) return;
    const { error } = await supabase.rpc("cancel_booking", { p_id: r.id });
    if (error) {
      showToast(toMessage(error.message));
    } else {
      showToast("예약이 취소되었습니다.", true);
      await supabase.channel(`slots-${r.resource_id}`).httpSend("changed", { type: "canceled", slot: r.slot, from: TAB_ID });
      router.refresh();
    }
    loadTaken();
    loadMine();
  }

  // 예약된 시간에 대기 신청
  async function joinWait(slot: string) {
    if (
      !confirm(
        `${label(slot)}은 이미 예약된 시간입니다.\n대기 신청을 하시겠습니까?\n\n취소가 나오면 대기 회원 중 신용 점수가 높은 순으로 자동 예약됩니다.`
      )
    )
      return;
    const { error } = await supabase.rpc("join_waitlist", { p_resource_id: resourceId, p_slot: slot });
    if (error) showToast(toMessage(error.message));
    else showToast(`${label(slot)} 대기 신청이 접수되었습니다.`, true);
    loadTaken();
    loadMine();
  }

  async function leaveWait(w: Wait) {
    const { error } = await supabase.rpc("leave_waitlist", { p_id: w.id });
    if (error) showToast(toMessage(error.message));
    else showToast("대기 신청이 취소되었습니다.", true);
    loadMine();
  }

  // 알림 확인 (id가 없으면 전부)
  async function readNotice(id?: number) {
    await supabase.rpc("read_notices", { p_id: id ?? null });
    setNotices((cur) => (id ? cur.filter((x) => x.id !== id) : []));
  }

  // 테스트용 결제: 결제되면 방문으로 자동 처리
  async function pay() {
    if (!paying) return;
    const r = paying;
    setBusySlot(r.slot);
    const { error } = await supabase.rpc("pay_reservation", { p_id: r.id });
    setBusySlot(null);
    setPaying(null);
    if (error) {
      showToast(toMessage(error.message));
    } else {
      showToast("결제가 완료되어 방문으로 처리되었습니다.", true);
      router.refresh();
    }
    loadMine();
  }
  const priceOf = (id: number) => names[id]?.price ?? 0;
  const capOf = (id: number) => resources.find((r) => r.id === id)?.capacity ?? 1;
  // 결제는 이용 시간(1시간) 안에만 (지난 예약은 관리자가 판정)
  const payable = due.filter((r) => now < new Date(r.slot).getTime() + 3600000);

  // 예약 제한 상태 (점수 50 미만)
  const suspended = grade.max === 0;
  // 동시에 잡을 수 있는 예약 수를 다 썼는지
  const full = !suspended && mine.length >= grade.max;
  const suspendedDay = suspendedUntil
    ? new Date(suspendedUntil).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric" })
    : null;

  // 늦은 취소(-15), 노쇼(-30)를 하면 등급이 내려가는지
  const lateDrop = dropAfter(score, -15);
  const noShowDrop = dropAfter(score, -30);
  const dropTo = lateDrop ?? noShowDrop;
  const dropMarks = [
    ...(lateDrop ? [{ value: score - 15, label: "−15" }] : []),
    ...(noShowDrop ? [{ value: score - 30, label: "−30" }] : []),
  ];

  const hours = resource
    ? Array.from(
        { length: resource.close_hour - resource.open_hour },
        (_, i) => resource.open_hour + i
      )
    : [];

  const md = (d: string) => `${Number(d.slice(5, 7))}.${Number(d.slice(8, 10))}`;

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[1fr_340px]">
      <div className="min-w-0 space-y-5">
        {/* 주간 시간표 */}
        <section className="box min-w-0">
          <h2 className="tit">{storeName ? `${storeName} 예약` : "예약하기"}</h2>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="seg pl-px">
              {resources.map((r) => (
                <button key={r.id} aria-pressed={r.id === resourceId} onClick={() => setResourceId(r.id)}>
                  {r.name}
                </button>
              ))}
            </div>
            <div className="num flex items-center gap-1.5 text-sm">
              <button className="btn px-2" disabled={weekNo === 0} onClick={() => setWeekNo(weekNo - 1)} aria-label="이전 주">
                &lt;
              </button>
              <strong className="px-1">
                {md(week[0])} ~ {md(week[6])}
              </strong>
              <button
                className="btn px-2"
                disabled={weekNo >= lastWeekNo}
                onClick={() => setWeekNo(weekNo + 1)}
                aria-label="다음 주"
              >
                &gt;
              </button>
            </div>
          </div>

          <div className="mt-3 overflow-x-auto">
            <table className="num w-full min-w-[520px] table-fixed border-collapse text-center text-xs">
              <thead>
                <tr>
                  <th className="w-14 border border-line bg-[#f7f8f9] py-1.5 font-normal text-sub">시간</th>
                  {week.map((d) => {
                    const dow = weekdayOf(d);
                    return (
                      <th
                        key={d}
                        className={`border border-line py-1.5 font-normal ${d === days[0] ? "bg-pine-wash" : "bg-[#f7f8f9]"}`}
                      >
                        <span className={dow === 0 ? "text-stop" : dow === 6 ? "text-top" : "text-sub"}>
                          {"일월화수목금토"[dow]}
                        </span>
                        <strong className="block text-sm text-ink">
                          {md(d)}
                          {d === days[0] && <span className="ml-1 text-[11px] font-normal text-pine">오늘</span>}
                        </strong>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {hours.map((h) => (
                  <tr key={h}>
                    <th className="border border-line bg-[#f7f8f9] font-normal text-sub">{h}:00</th>
                    {week.map((d) => {
                      const slot = slotOf(d, h);
                      const inRange = days.includes(d);
                      const isPast = new Date(slot).getTime() <= now;
                      const isMine = mine.some((m) => m.resource_id === resourceId && sameTime(m.slot, slot));
                      const isTaken = taken.some((t) => sameTime(t, slot));
                      const isHeld = !isTaken && held.some((t) => sameTime(t, slot));
                      const isWaiting = waits.some((w) => w.resource_id === resourceId && sameTime(w.slot, slot));
                      const isPeak = isPeakAt(d, h);
                      const peakBlocked = isPeak && !grade.peak;
                      const closed = !inRange || isPast || suspended;
                      const open = !closed && !isMine && !isTaken && !full && !peakBlocked;
                      return (
                        <td key={d} className={`h-9 border border-line p-0 ${d === days[0] ? "bg-pine-wash/40" : ""}`}>
                          {isMine ? (
                            <span className="flex h-full items-center justify-center bg-pine font-semibold text-white">
                              내 예약
                            </span>
                          ) : isTaken ? (
                            isWaiting ? (
                              <span className="hatch flex h-full items-center justify-center font-semibold text-top">
                                대기 중
                              </span>
                            ) : closed || group ? (
                              <span className="hatch flex h-full items-center justify-center text-[#8b9198]">
                                {group ? "마감" : "예약됨"}
                              </span>
                            ) : (
                              <button
                                onClick={() => joinWait(slot)}
                                title="대기 신청"
                                className="hatch h-full w-full text-[#8b9198] hover:text-ink hover:underline"
                              >
                                예약됨
                              </button>
                            )
                          ) : closed ? (
                            <span className="block h-full bg-[#f0f1f3]" />
                          ) : (
                            <button
                              disabled={!open || busySlot !== null}
                              onClick={() => hold(slot)}
                              title={`${md(d)} ${h}:00`}
                              className={`relative h-full w-full ${
                                isHeld
                                  ? "bg-warn-wash text-warn"
                                  : open
                                  ? "text-pine hover:bg-pine hover:text-white"
                                  : "text-[#a9aeb4]"
                              }`}
                            >
                              {busySlot === slot ? "..." : isHeld ? "결정 중" : peakBlocked ? "불가" : full ? "한도" : "가능"}
                              {isPeak && <i className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-warn" />}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-sub">
            <li className="flex items-center gap-1">
              <i className="inline-block h-3 w-3 bg-pine" /> 내 예약
            </li>
            <li className="flex items-center gap-1">
              <i className="hatch inline-block h-3 w-3 border border-line" /> {group ? "마감 (정원이 다 참)" : "예약됨 (누르면 대기 신청)"}
            </li>
            <li className="flex items-center gap-1">
              <i className="inline-block h-3 w-3 border border-line bg-warn-wash" /> 다른 회원 결정 중
            </li>
            <li className="flex items-center gap-1">
              <i className="inline-block h-3 w-3 border border-line bg-[#f0f1f3]" /> 지난 시간, 예약 기간 아님
            </li>
            <li className="flex items-center gap-1">
              <i className="inline-block h-1.5 w-1.5 rounded-full bg-warn" /> 인기 시간대
            </li>
          </ul>
          <p className="mt-3 text-xs leading-5 text-sub">
            ※ {resource?.name} 운영 시간은 {resource?.open_hour}:00 ~ {resource?.close_hour}:00이며, 1시간 단위로 예약합니다.
            {group && resource && (
              <>
                <br />※ 같은 시간에 정원 {resource.capacity}명까지 예약을 받습니다. 확인 창에서 인원을 고릅니다.
              </>
            )}
            <br />※ &apos;가능&apos; 칸을 누르면 확인 창이 뜨고, {HOLD_SECONDS}초 안에 예약하기를 눌러야 예약됩니다.
            <br />※ 같은 시간을 여러 명이 누르면 먼저 누른 회원에게 우선권이 있습니다.
            {resource && (
              <>
                <br />※ 이용 요금은 1시간 {won(resource.price)}이며, 예약한 시간 안에 이 화면에서 결제합니다. (테스트 결제)
              </>
            )}
            {!group && (
              <>
                <br />※ &apos;예약됨&apos; 칸을 누르면 대기 신청을 할 수 있습니다. 취소가 나오면 신용 점수가 높은 순으로 자동 예약됩니다.
              </>
            )}
          </p>
        </section>

        {!suspended && (
          <AiHelper
            resources={resources}
            onPick={(rid, slot) => {
              setResourceId(rid);
              hold(slot, rid);
            }}
          />
        )}
      </div>

      <aside className="space-y-5">
        {/* 알림 (예약 전날 알림, 대기 배정 알림) */}
        {notices.length > 0 && (
          <section className="box">
            <h2 className="tit flex items-center">
              알림 <span className="num ml-1 text-stop">{notices.length}</span>
              <button className="ml-auto text-xs font-normal text-sub hover:text-ink hover:underline" onClick={() => readNotice()}>
                모두 확인
              </button>
            </h2>
            <ul className="-mt-2 divide-y divide-[#eceef0]">
              {notices.map((n) => (
                <li key={n.id} className="flex items-start justify-between gap-3 py-3 text-sm leading-6">
                  <span>
                    <span className={`mr-1.5 text-xs font-semibold ${n.kind === "reminder" ? "text-warn" : "text-pine"}`}>
                      [{n.kind === "reminder" ? "예약 알림" : n.kind === "assigned" ? "대기 배정" : "이의신청"}]
                    </span>
                    {n.body}
                  </span>
                  <button className="btn shrink-0" onClick={() => readNotice(n.id)}>
                    확인
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 예약 시각이 지난 예약: 결제하면 방문 처리 */}
        {payable.length > 0 && (
          <section className="box border-pine">
            <h2 className="tit">이용 요금 결제</h2>
            <ul className="-mt-2 divide-y divide-[#eceef0]">
              {payable.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                  <span>
                    <span className="font-semibold">{label(r.slot)}</span>
                    <span className="ml-1.5 text-sub">
                      {names[r.resource_id]?.name}
                      {r.is_group && ` ${r.party_size}명`}
                    </span>
                    <span className="num block text-xs leading-5 text-sub">{won(priceOf(r.resource_id))}</span>
                  </span>
                  <button className="btn btn-main shrink-0" onClick={() => setPaying(r)}>
                    결제
                  </button>
                </li>
              ))}
            </ul>
            <p className="text-xs leading-5 text-sub">
              ※ 결제하면 방문으로 처리되어 신용 점수가 5점 오릅니다.
              <br />※ 결제는 예약한 1시간 안에만 할 수 있습니다.
            </p>
          </section>
        )}

        {/* 점수와 등급 */}
        <section className="box">
          <h2 className="tit">내 신용 점수</h2>
          <p className="num">
            <strong className={`text-3xl font-extrabold ${GRADE_TEXT[grade.name]}`}>{score}</strong>
            <span className="ml-1 text-sub">점</span>
            <span className={`ml-3 font-bold ${GRADE_TEXT[grade.name]}`}>{grade.name} 등급</span>
          </p>
          <ScoreRuler score={score} marks={dropMarks} />

          {suspended ? (
            <p className="text-sm leading-6 text-stop">
              ※ 점수가 50점 미만이라 새 예약이 제한됩니다.
              {suspendedDay && ` ${suspendedDay}부터 다시 예약할 수 있습니다.`}
            </p>
          ) : (
            <>
              <table className="info num w-full text-sm">
                <tbody>
                  <tr>
                    <th>예약 가능 기간</th>
                    <td>오늘부터 {grade.days}일</td>
                  </tr>
                  <tr>
                    <th>동시 예약</th>
                    <td>
                      {grade.max}건 중 {mine.length}건 사용
                    </td>
                  </tr>
                  <tr>
                    <th>무료 취소</th>
                    <td>예약 {grade.cancelHours}시간 전까지</td>
                  </tr>
                  <tr>
                    <th>인기 시간대</th>
                    <td>{grade.peak ? "예약 가능" : "예약 불가"}</td>
                  </tr>
                </tbody>
              </table>

              <div className="mt-3 space-y-1 text-xs leading-5">
                {/* 등급 하락 경고: 늦은 취소나 노쇼 한 번이면 등급이 내려가는 점수일 때 */}
                {dropTo && (
                  <p className="text-warn">
                    ※ {lateDrop ? "늦은 취소(−15점) 또는 노쇼(−30점)" : "노쇼(−30점)"} 1회 시 {dropTo.name} 등급으로
                    내려갑니다. ({limitText(dropTo)})
                  </p>
                )}
                {full && <p className="text-stop">※ 동시 예약 {grade.max}건을 모두 사용 중이라 새로 예약할 수 없습니다.</p>}
                {score < 100 && <p className="text-sub">※ 점수는 매월 1일 5점씩 회복됩니다. (100점까지)</p>}
              </div>
            </>
          )}
        </section>

        {/* 내 예약 */}
        <section className="box">
          <h2 className="tit">내 예약 {mine.length > 0 && <span className="num text-pine">{mine.length}</span>}</h2>
          {mine.length === 0 ? (
            <p className="py-4 text-center text-sm text-sub">예약 내역이 없습니다.</p>
          ) : (
            <ul className="-mt-2 divide-y divide-[#eceef0]">
              {mine.map((r) => {
                const deadline = new Date(r.slot).getTime() - grade.cancelHours * 3600000;
                const late = now > deadline;
                return (
                  <li key={r.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                    <span>
                      <span className="font-semibold">{label(r.slot)}</span>
                      <span className="ml-1.5 text-sub">
                        {names[r.resource_id]?.name}
                        {r.is_group && ` ${r.party_size}명`}
                      </span>
                      <span className={`block text-xs leading-5 ${late ? "text-stop" : "text-sub"}`}>
                        {late
                          ? `무료 취소 마감 지남 (취소 시 −15점${lateDrop ? `, ${lateDrop.name} 등급으로 하락` : ""})`
                          : `무료 취소 ${label(new Date(deadline).toISOString())}까지`}
                      </span>
                    </span>
                    <button className="btn shrink-0" onClick={() => cancel(r)}>
                      취소
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* 대기 신청 */}
        {waits.length > 0 && (
          <section className="box">
            <h2 className="tit">
              대기 신청 <span className="num text-pine">{waits.length}</span>
            </h2>
            <ul className="-mt-2 divide-y divide-[#eceef0]">
              {waits.map((w) => (
                <li key={w.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                  <span>
                    <span className="font-semibold">{label(w.slot)}</span>
                    <span className="ml-1.5 text-sub">{names[w.resource_id]?.name}</span>
                  </span>
                  <button className="btn shrink-0" onClick={() => leaveWait(w)}>
                    대기 취소
                  </button>
                </li>
              ))}
            </ul>
            <p className="text-xs leading-5 text-sub">
              ※ 취소가 나오면 자동으로 예약됩니다. 배정 시점에 등급 조건(동시 예약 수 등)에 맞지 않으면 다음 순서로 넘어갑니다.
            </p>
          </section>
        )}
      </aside>

      {/* 결제 창 (테스트) */}
      {paying && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-black/50 px-4" onClick={() => setPaying(null)}>
          <div className="w-full max-w-[380px] bg-white text-sm shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="bg-pine px-5 py-3 text-white">
              <strong className="text-base">이용 요금 결제</strong>
            </div>
            <div className="px-5 pt-3 pb-5">
              <table className="info num w-full">
                <tbody>
                  <tr>
                    <th>예약 대상</th>
                    <td>{names[paying.resource_id]?.name}</td>
                  </tr>
                  <tr>
                    <th>이용 일시</th>
                    <td>{label(paying.slot)}</td>
                  </tr>
                  <tr>
                    <th>결제 금액</th>
                    <td>{won(priceOf(paying.resource_id))}</td>
                  </tr>
                  <tr>
                    <th>결제 수단</th>
                    <td>테스트 결제</td>
                  </tr>
                </tbody>
              </table>
              <p className="mt-3 text-xs leading-5 text-sub">
                ※ 테스트 결제이며 실제로 돈이 빠져나가지 않습니다.
                <br />※ 결제 기록이 남으면 방문으로 자동 처리됩니다.
              </p>
              <div className="mt-4 grid grid-cols-[1fr_2fr] gap-2">
                <button className="btn py-2.5" onClick={() => setPaying(null)}>
                  닫기
                </button>
                <button disabled={busySlot !== null} className="btn btn-main py-2.5" onClick={pay}>
                  {won(priceOf(paying.resource_id))} 결제하기
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 예약 확인 창 (떠 있는 동안은 예약 대기 상태) */}
      {pending && (
        <div
          className="fixed inset-0 z-10 flex items-center justify-center bg-black/50 px-4"
          onClick={() => cancelHold()}
        >
          <div className="w-full max-w-[380px] bg-white text-sm shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between bg-pine px-5 py-3 text-white">
              <strong className="text-base">예약 확인</strong>
              <span className="num text-xs">남은 시간 {left}초</span>
            </div>
            <div className="px-5 pt-3 pb-5">
              <table className="info num w-full">
                <tbody>
                  <tr>
                    <th>예약 대상</th>
                    <td>{names[pending.resourceId]?.name}</td>
                  </tr>
                  <tr>
                    <th>예약 일시</th>
                    <td>{label(pending.slot)}</td>
                  </tr>
                  {group && (
                    <tr>
                      <th>인원</th>
                      <td>
                        <select
                          className="field px-2 py-1"
                          value={pending.party}
                          onChange={(e) => setPending({ ...pending, party: Number(e.target.value) })}
                        >
                          {Array.from({ length: Math.max(1, pending.left ?? capOf(pending.resourceId)) }, (_, i) => i + 1).map((n) => (
                            <option key={n} value={n}>
                              {n}명
                            </option>
                          ))}
                        </select>
                        {pending.left !== null && (
                          <span className="ml-2 text-xs text-sub">
                            남은 자리 {pending.left}명 (정원 {capOf(pending.resourceId)}명)
                          </span>
                        )}
                      </td>
                    </tr>
                  )}
                  <tr>
                    <th>이용 요금</th>
                    <td>{won(priceOf(pending.resourceId))} (이용 당일 결제)</td>
                  </tr>
                  <tr>
                    <th>무료 취소</th>
                    <td>
                      {label(new Date(new Date(pending.slot).getTime() - grade.cancelHours * 3600000).toISOString())}
                      까지
                    </td>
                  </tr>
                </tbody>
              </table>
              {pending.ahead > 0 && !pending.note && (
                <p className="mt-3 text-warn">
                  ※ 먼저 누른 회원이 {pending.ahead}명 있습니다. 그 회원이 취소하면 예약할 수 있습니다.
                </p>
              )}
              {pending.note && (
                <p className={`mt-3 ${pending.note.endsWith("예약됩니다.") ? "font-semibold text-pine" : "text-warn"}`}>
                  ※ {pending.note}
                </p>
              )}
              <p className="mt-3 text-xs text-sub">※ 시간 안에 예약하지 않으면 자동으로 취소됩니다.</p>
              <div className="mt-4 grid grid-cols-[1fr_2fr] gap-2">
                <button className="btn py-2.5" onClick={() => cancelHold()}>
                  닫기
                </button>
                <button disabled={busySlot !== null} className="btn btn-main py-2.5" onClick={confirmHold}>
                  예약하기
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 알림 */}
      {toast && (
        <div
          className={`fixed bottom-6 left-1/2 z-20 w-max max-w-[90vw] -translate-x-1/2 px-5 py-3 text-sm text-white shadow-lg ${
            toast.ok ? "bg-ink" : "bg-stop"
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}
