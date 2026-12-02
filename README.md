# ReelView – Frontend

Giao diện HTML/JS thuần (không cần build) cho ReelView. Backend: repo `reelview-backend`.

- Dữ liệu reels lưu trong **IndexedDB của trình duyệt**, kèm lịch sử số liệu để tính tăng trưởng.
- **Không tự quét.** Người dùng bấm "Đồng bộ dữ liệu" để cập nhật (2 page cùng lúc, mỗi page 100 reels mới nhất). Mỗi lần cách nhau ít nhất 30 phút, server kiểm tra (`POST /api/sync`) nên không spam được.
- **Lượt xem theo ngày** (Hôm nay / 3 / 7 / 30 / 90 ngày): lấy từ số liệu theo ngày của Facebook (`page_video_views`, có sẵn 90 ngày lịch sử). Riêng hôm nay và cột "+ Trong kỳ" của từng reel tính từ các lần đồng bộ (`growth.js`).
- Nút **Xuất dữ liệu / Nhập dữ liệu** để sao lưu hoặc chuyển sang máy khác. Nút **Xuất CSV** để xuất reels của từng page.

## Chạy ở máy local

```bash
# Backend đang chạy ở http://localhost:3000
node dev-server.mjs        # mở http://localhost:5173
```
`dev-server.mjs` phục vụ file tĩnh và proxy `/api`, `/auth` sang backend, giống `vercel.json` trên Vercel. Đổi địa chỉ backend bằng biến `BACKEND_URL`.

## Deploy lên Vercel

1. Sửa `vercel.json`: thay `https://reelview-api.onrender.com` bằng URL thật của service trên Render, rồi commit và push.
2. Vercel -> **Add New -> Project** -> import repo này. Framework Preset: **Other**, không cần Build Command.
3. Lấy URL Vercel (vd `https://reelview-frontend.vercel.app`) rồi:
   - Điền vào biến `FRONTEND_URL` của backend trên Render.
   - Thêm `https://reelview-frontend.vercel.app/auth/callback` vào *Valid OAuth Redirect URIs* của Facebook App.

## Vì sao proxy thay vì gọi thẳng Render

Trình duyệt chỉ làm việc với domain Vercel, nên cookie đăng nhập là first-party. Gọi thẳng `*.onrender.com` từ domain khác sẽ dùng cookie bên thứ ba, vốn bị Safari, Chrome và chế độ ẩn danh chặn, và cũng phải cấu hình CORS.
