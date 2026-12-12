# Zeyluna

[![GitHub stars](https://img.shields.io/github/stars/lorenzocadet002-sketch/zeyluna?labelColor=black&style=for-the-badge&color=2563EB)](https://github.com/lorenzocadet002-sketch/zeyluna/stargazers)

![Zeyluna — AI teammates you actually own](./docs/readme-hero.png)

Zeyluna là AI agent mã nguồn mở cho các trợ lý chạy liên tục, tự lưu trữ trên máy của bạn. Zeyluna có trên web, ứng dụng desktop Electron và di động. Bạn có thể dùng mô hình và nhà cung cấp máy tính của riêng mình, hoặc chạy toàn bộ hệ thống trên máy cục bộ.

Tài liệu này là bản dịch tiếng Việt của [README tiếng Anh](./README.md). Các tài liệu được liên kết hiện chỉ có tiếng Anh. Xem thêm tại [Zeyluna](https://github.com/lorenzocadet002-sketch/zeyluna).

## Bắt đầu nhanh (published images)

Cần có Docker Engine, Compose plugin, curl và OpenSSL. Không cần clone mã nguồn hay cài Node. Trên Linux, trình cài đặt tự cài Docker khi chạy với quyền root.

```bash
mkdir -p zeyluna && cd zeyluna &&
curl -fsSLO https://raw.githubusercontent.com/lorenzocadet002-sketch/zeyluna/main/infra/compose/install-images.sh &&
bash install-images.sh
```

Trình cài đặt tải các tệp Compose, tạo `.env` với các secret ngẫu nhiên rồi khởi động Zeyluna. Khi chạy lại, tệp `.env` cũ được giữ nguyên.

Mở [http://127.0.0.1:5173](http://127.0.0.1:5173), tạo tài khoản rồi kết nối một mô hình. Máy tính Docker cục bộ được bật sẵn.

Bản cài mới dùng image `latest` (bản phát hành ổn định). Chi tiết về tag xem [hướng dẫn tự lưu trữ](./docs/self-host.md#published-images-no-checkout).

## Chạy trên máy chủ

Trợ lý chạy liên tục khi backend nằm trên máy chủ. Dùng cùng trình cài đặt trên một VPS có 2 vCPU và 4 GB RAM, rồi kết nối từ ứng dụng desktop, di động hoặc trình duyệt.

```bash
bash install-images.sh --prepare-only
# edit .env: SANDBOX_PROVIDER=boat (or e2b / daytona / createos) with its API key, RAKAZO_HOST=your.domain
bash install-images.sh
```

Đặt HTTPS trước cổng 5173 (xem [self-host-production.md](./docs/self-host-production.md#public-single-vm-deployment)). Trong ứng dụng desktop, chọn **Existing instance** rồi nhập địa chỉ `https://`.

## Ngôn ngữ giao diện

Để dùng tiếng Việt trên web hoặc ứng dụng desktop, chọn **Tiếng Việt** trong **Cài đặt (Settings) → Ngôn ngữ (Language)**. Trên ứng dụng di động, chọn trong **Tài khoản (Account) → Ngôn ngữ (Language)**.

## Tài liệu

- [Tự lưu trữ](./docs/self-host.md)
- [Cấu hình](./docs/self-host-configuration.md)
- [Secret](./docs/self-host-secrets.md)
- [Tài khoản và đăng nhập](./docs/self-host-accounts.md)
- [Mô hình](./docs/self-host-models.md)
- [Production](./docs/self-host-production.md)
- [Sao lưu và khôi phục](./docs/self-host-backups.md)
- [Nâng cấp](./docs/self-host-upgrading.md)
- [Xử lý sự cố](./docs/troubleshooting.md)
- [Bắt đầu sử dụng](./docs/getting-started.md)
- [Trợ lý và hội thoại](./docs/bots-and-chats.md)
- [Kết nối ứng dụng](./docs/integrations.md)
- [Tác vụ định kỳ](./docs/routines.md)
- [Phê duyệt](./docs/approvals.md)
- [Máy tính của trợ lý](./docs/computer.md)
- [Bộ nhớ](./docs/memory.md)

Câu hỏi và ý tưởng, mời trao đổi tại [GitHub Issues](https://github.com/lorenzocadet002-sketch/zeyluna/issues).
