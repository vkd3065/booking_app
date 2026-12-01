import StoreView from "../../store-view";

// 매장별 예약 화면: /s/매장주소
export default async function StorePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <StoreView slug={slug} />;
}
