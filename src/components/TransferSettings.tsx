import { useState } from 'react'
import QRCode from 'qrcode'
import { Copy, QrCode } from 'lucide-react'
import { toast } from 'sonner'
import { exportPrefsCode, importPrefsCode, transferLink } from '@/sync/prefs'
import { Button } from './ui/button'
import { Textarea } from './ui/input'

/** Move all settings (AI keys, Supabase, work hours…) to another device by QR code or a pasted code */
export function TransferSettings() {
  const [code, setCode] = useState<string | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [paste, setPaste] = useState('')

  const make = async () => {
    const c = exportPrefsCode()
    setCode(c)
    setQr(await QRCode.toDataURL(transferLink(c), { margin: 1, width: 240, errorCorrectionLevel: 'L' }).catch(() => null))
  }

  return (
    <div className="grid gap-3 rounded-xl border p-4">
      <div className="text-sm">
        <div className="font-medium">Chuyển cài đặt sang máy khác (không cần đăng nhập)</div>
        <div className="text-xs text-muted-foreground">
          Gồm key AI, Supabase (URL + key), giờ làm việc, Pomodoro, nhắc nhở, giao diện, lịch Google đã chọn. Máy mới quét mã QR bằng camera, hoặc dán mã vào ô bên dưới.
        </div>
      </div>
      {!code ? (
        <Button variant="outline" className="justify-self-start" onClick={make}>
          <QrCode /> Tạo mã chuyển cài đặt
        </Button>
      ) : (
        <div className="grid gap-3 sm:grid-cols-[auto_1fr] sm:items-start">
          {qr && <img src={qr} alt="Mã QR chuyển cài đặt" className="size-48 rounded-lg border bg-white p-1" />}
          <div className="grid gap-2">
            <p className="rounded-lg bg-warning/10 p-2 text-xs text-warning">⚠️ Mã chứa key AI của bạn — chỉ dùng cho máy của mình, đừng gửi cho người khác.</p>
            <Textarea readOnly value={code} rows={4} className="font-mono text-[10px]" onFocus={(e) => e.currentTarget.select()} />
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void navigator.clipboard.writeText(code)
                  toast.success('Đã copy mã')
                }}
              >
                <Copy /> Copy mã
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setCode(null)}>
                Ẩn
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              iPhone: app đã cài (Thêm vào MH chính) không chung dữ liệu với Safari — hãy mở app rồi <b>dán mã</b> thay vì quét QR.
            </p>
          </div>
        </div>
      )}
      <div className="grid gap-2 border-t pt-3">
        <div className="text-xs font-medium">Nhận cài đặt từ máy khác</div>
        <div className="flex gap-2">
          <Textarea rows={2} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="Dán mã (hoặc link) chuyển cài đặt vào đây" className="font-mono text-[11px]" />
          <Button
            className="self-start"
            disabled={!paste.trim()}
            onClick={() => {
              if (importPrefsCode(paste)) {
                toast.success('Đã nhận cài đặt', { description: 'Key AI, giờ làm việc, Supabase… đã được áp dụng.' })
                setPaste('')
              } else toast.error('Mã không đúng — copy lại toàn bộ mã từ máy kia')
            }}
          >
            Nhận
          </Button>
        </div>
      </div>
    </div>
  )
}
