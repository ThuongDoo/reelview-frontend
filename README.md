# ReelView – Frontend

Giao diện HTML/JS thuần (không cần build) cho ReelView. Backend: repo `reelview-backend`.

## Chạy ở máy local

```bash
# Backend đang chạy ở http://localhost:3000
node dev-server.mjs        # mở http://localhost:5173
```
`dev-server.mjs` phục vụ file tĩnh và proxy `/api`, `/auth` sang backend, giống `vercel.json` trên Vercel. Đổi địa chỉ backend bằng biến `BACKEND_URL`.

## Deploy lên Vercel

1. Sửa `vercel.json`: thay `https://reelview-api.onrender.com` bằng URL thật của service trên Render.
2. Vercel -> **Add New -> Project** -> import repo này.
   - Framework Preset: **Other**. Không cần Build Command hay Output Directory.
3. Lấy URL Vercel (vd `https://reelview.vercel.app`) rồi:
   - Điền vào biến `FRONTEND_URL` của backend trên Render.
   - Thêm `https://reelview.vercel.app/auth/callback` vào *Valid OAuth Redirect URIs* của Facebook App.

## Vì sao proxy thay vì gọi thẳng Render

Trình duyệt chỉ làm việc với domain Vercel, nên cookie đăng nhập là cookie first-party. Gọi thẳng `*.onrender.com` từ domain khác sẽ dùng cookie bên thứ ba, vốn bị Safari, Chrome và chế độ ẩn danh chặn, và cũng phải cấu hình CORS.
