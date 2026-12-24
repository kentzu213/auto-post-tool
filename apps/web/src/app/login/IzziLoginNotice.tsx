'use client';

import { useEffect, useState } from 'react';

const NOTICES = {
  open: {
    title: 'Mở Auto Post từ Izzi AI',
    text: 'Auto Post dùng tài khoản Izzi của bạn. Trong Izzi AI, vào Library rồi chọn Auto Post.',
  },
  expired: {
    title: 'Phiên làm việc đã hết hạn',
    text: 'Quay lại Library trong Izzi AI và mở lại Auto Post. Bài và lịch của bạn vẫn còn.',
  },
  unavailable: {
    title: 'Chưa kết nối được với Izzi',
    text: 'Máy chủ Izzi chưa trả lời. Hãy mở lại Auto Post từ Izzi AI sau ít phút.',
  },
};

/** Shown instead of a login form when Auto Post runs on Izzi accounts. */
export default function IzziLoginNotice() {
  const [notice, setNotice] = useState(NOTICES.open);

  useEffect(() => {
    const reason = new URLSearchParams(window.location.search).get('izzi');
    if (reason === 'expired' || reason === 'unavailable') setNotice(NOTICES[reason]);
  }, []);

  return (
    <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <section style={{ maxWidth: 420, textAlign: 'center' }}>
        <h1 style={{ fontSize: 24, lineHeight: 1.3, margin: '0 0 12px' }}>{notice.title}</h1>
        <p style={{ fontSize: 16, lineHeight: 1.6, margin: 0 }}>{notice.text}</p>
      </section>
    </main>
  );
}
