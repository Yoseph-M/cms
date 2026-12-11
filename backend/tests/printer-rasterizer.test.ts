import { buildEscPosCustomerReceipt, buildEscPosKitchenTicket } from '../src/services/printer.service';
import { renderEscPosRasterLine, sanitizePrintText } from '../src/services/printer-rasterizer';

function rasterCommandCount(payload: Buffer): number {
  let count = 0;
  for (let index = 0; index + 8 <= payload.length;) {
    if (payload[index] !== 0x1d || payload[index + 1] !== 0x76 || payload[index + 2] !== 0x30) {
      index += 1;
      continue;
    }
    const widthBytes = payload[index + 4] + payload[index + 5] * 256;
    const heightDots = payload[index + 6] + payload[index + 7] * 256;
    const end = index + 8 + widthBytes * heightDots;
    if (end > payload.length) break;
    count += 1;
    index = end;
  }
  return count;
}

describe('Amharic ESC/POS raster printing', () => {
  it.each([
    ['58mm', 384, 48],
    ['80mm', 576, 72],
  ] as const)('writes the GS v 0 raster header at %s paper width', (paperSize, widthDots, widthBytes) => {
    const payload = renderEscPosRasterLine('የበሬ ጥብስ', widthDots);

    expect([...payload.subarray(0, 8)]).toEqual([
      0x1d, 0x76, 0x30, 0x00,
      widthBytes, 0x00,
      28, 0x00,
    ]);
    expect(payload).toHaveLength(8 + widthBytes * 28);
    expect(payload.subarray(8).some((byte) => byte !== 0)).toBe(true);
    expect(paperSize).toMatch(/mm/);
  });

  it('replaces hostile control and bidi characters before rasterizing text', () => {
    const safe = sanitizePrintText('ስም\u001b@\u001dV\u0000\u202e');

    expect(safe).toBe('ስም?@?V??');
    expect(safe).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(renderEscPosRasterLine(safe, 384).subarray(0, 4)).toEqual(
      Buffer.from([0x1d, 0x76, 0x30, 0x00]),
    );
  });

  it('uses Amharic item, note, and staff names when supplied and falls back to English', () => {
    const base = {
      clientOrderId: '123e4567',
      tableNumber: '12',
      waiterName: 'ሰላም',
      createdAt: new Date('2026-09-05T08:45:00.000Z'),
    };
    const withAmharic = buildEscPosKitchenTicket({
      ...base,
      items: [{ name: 'Doro Wat', nameAmharic: 'ዶሮ ወጥ', quantity: 2, notes: 'በርበሬ አይጨምሩ' }],
    });
    const fallback = buildEscPosKitchenTicket({
      ...base,
      waiterName: 'Staff',
      items: [{ name: 'Doro Wat', nameAmharic: null, quantity: 2 }],
    });

    expect(rasterCommandCount(withAmharic)).toBeGreaterThanOrEqual(3);
    expect(rasterCommandCount(fallback)).toBe(0);
  });

  it('rasterizes Amharic receipt item and cashier names', () => {
    const receipt = buildEscPosCustomerReceipt(
      {
        clientOrderId: '123e4567',
        createdAt: new Date('2026-09-05T08:45:00.000Z'),
        items: [{ name: 'Doro Wat', nameAmharic: 'ዶሮ ወጥ', quantity: 1, unitPrice: 250 }],
        totalAmount: 250,
      },
      {
        method: 'CASH',
        amountPaid: 250,
        cashierName: 'ሰላም',
        paidAt: new Date('2026-09-05T08:45:00.000Z'),
      },
    );

    expect(rasterCommandCount(receipt)).toBeGreaterThanOrEqual(2);
  });

  it('caps long rasterized text without cutting through a raster payload', () => {
    const payload = buildEscPosKitchenTicket({
      clientOrderId: '123e4567',
      tableNumber: '12',
      createdAt: new Date('2026-09-05T08:45:00.000Z'),
      items: [{ name: 'Doro Wat', nameAmharic: 'ዶሮ'.repeat(2_000), quantity: 1 }],
    });

    expect(payload.length).toBeLessThanOrEqual(64 * 1024);
    expect(payload.toString('ascii')).toContain('... (truncated)');
  });
});
