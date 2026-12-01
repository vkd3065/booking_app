"use client";

import { useState } from "react";
import Admin from "./admin";
import Overview from "./overview";
import Members from "./members";
import PeakHours from "./peak";
import StatsView from "./stats";
import Resources from "./resources";
import Appeals from "./appeals";
import Assistant from "./assistant";

type Resource = { id: number; name: string; open_hour: number; close_hour: number };

// 매장 주인 메뉴: 자기 매장만 / 사이트 관리자 메뉴: 신용 점수가 회원 전체 공통이라 전체를 봄
const STORE_TABS = ["판정", "예약 현황", "인기 시간대", "예약 대상"] as const;
const ADMIN_TABS = ["회원", "통계", "이의신청", "AI 도우미"] as const;
type Tab = (typeof STORE_TABS)[number] | (typeof ADMIN_TABS)[number];
const TITLES: Record<Tab, string> = {
  판정: "방문 / 노쇼 판정",
  "예약 현황": "날짜별 예약 현황",
  회원: "회원 점수 조회",
  통계: "예약 통계",
  "인기 시간대": "인기 시간대 설정",
  "예약 대상": "예약 대상 관리",
  이의신청: "노쇼 이의신청 처리",
  "AI 도우미": "운영 리포트 / 기록 조회 (AI)",
};

export default function Tabs({
  resources,
  storeId,
  storeName,
  group,
  isAdmin,
}: {
  resources: Resource[];
  storeId: number | null;
  storeName: string;
  group: boolean;
  isAdmin: boolean;
}) {
  const tabs: Tab[] = [...(storeId ? STORE_TABS : []), ...(isAdmin ? ADMIN_TABS : [])];
  const [tab, setTab] = useState<Tab>(tabs[0]);

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[180px_1fr]">
      <nav className="flex overflow-x-auto border border-line bg-white lg:block">
        <p className="hidden border-b-2 border-ink px-4 py-3 font-bold lg:block">{isAdmin ? "관리자 메뉴" : storeName}</p>
        {tabs.map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`shrink-0 px-4 py-3 text-left text-sm lg:block lg:w-full lg:border-b lg:border-[#eceef0] ${
              tab === t ? "bg-pine font-bold text-white" : "hover:bg-wash"
            }`}
          >
            {t}
          </button>
        ))}
      </nav>
      <section className="box min-w-0">
        <h2 className="tit">{TITLES[tab]}</h2>
        {tab === "판정" && storeId && <Admin storeId={storeId} />}
        {tab === "예약 현황" && <Overview resources={resources} />}
        {tab === "회원" && <Members />}
        {tab === "통계" && <StatsView />}
        {tab === "인기 시간대" && <PeakHours resources={resources} />}
        {tab === "예약 대상" && storeId && <Resources storeId={storeId} group={group} />}
        {tab === "이의신청" && <Appeals />}
        {tab === "AI 도우미" && <Assistant />}
      </section>
    </div>
  );
}
