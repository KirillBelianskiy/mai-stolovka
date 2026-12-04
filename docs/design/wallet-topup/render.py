"""Render the checkout and top-up concepts. Run with uv run --no-project --with pillow python."""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SCALE = 2
WIDTH, HEIGHT = 402, 760
BG, CARD, PANEL = "#0c1320", "#162133", "#111a2a"
INK, MUTED, LINE = "#f4f7fd", "#acbad1", "#293951"
BLUE, ACTION, MINT, AMBER = "#c0d0ff", "#2857ed", "#a3eece", "#f6d18a"
OUT = Path(__file__).resolve().parent


def font(size, bold=False):
    mac = Path("/System/Library/Fonts/HelveticaNeue.ttc")
    if mac.exists():
        return ImageFont.truetype(str(mac), size * SCALE, index=int(bold))
    linux = "/usr/share/fonts/truetype/dejavu/DejaVuSans" + ("-Bold.ttf" if bold else ".ttf")
    return ImageFont.truetype(linux, size * SCALE)


def point(*values):
    return tuple(int(value * SCALE) for value in values)


def canvas():
    image = Image.new("RGB", point(WIDTH, HEIGHT), BG)
    return image, ImageDraw.Draw(image)


def box(draw, x, y, w, h, fill, radius=14, outline=None):
    draw.rounded_rectangle(
        point(x, y, x + w, y + h), radius * SCALE, fill=fill, outline=outline, width=SCALE
    )


def text(draw, x, y, value, size=15, *, bold=False, color=INK, anchor="lt"):
    draw.text(point(x, y), value, font=font(size, bold), fill=color, anchor=anchor)


def line(draw, x, y, end):
    draw.line(point(x, y, end, y), fill=LINE, width=SCALE)


def button(draw, x, y, w, h, label, *, fill=ACTION, ink=INK, outline=None):
    box(draw, x, y, w, h, fill, radius=13, outline=outline)
    text(draw, x + w / 2, y + h / 2, label, bold=True, color=ink, anchor="mm")


def checkout():
    image, draw = canvas()
    text(draw, 22, 28, "‹", 32, color=BLUE)
    text(draw, 58, 33, "Оформление", 17, bold=True)
    text(draw, 22, 87, "Ваш заказ", 25, bold=True)
    box(draw, 22, 133, 358, 64, CARD)
    text(draw, 38, 149, "В зале · 10:37–11:37", bold=True, color=MINT)
    text(draw, 38, 173, "Время указано по Москве", 13, color=MUTED)
    text(draw, 22, 229, "Ваш обед", 19, bold=True)
    for y, name, price in [(266, "Булочка с корицей", "67 ₽"), (324, "Чай", "30 ₽")]:
        box(draw, 22, y, 44, 44, CARD, 12)
        draw.ellipse(point(31, y + 9, 57, y + 35), outline=BLUE, width=2 * SCALE)
        text(draw, 80, y + 5, name, bold=True)
        text(draw, 80, y + 25, "1 порция", 13, color=MUTED)
        text(draw, 380, y + 12, price, bold=True, anchor="rt")
    line(draw, 22, 386, 380)
    text(draw, 22, 404, "Итого · 2 порции")
    text(draw, 380, 404, "97 ₽", bold=True, anchor="rt")
    box(draw, 22, 449, 358, 175, "#1c3566", 18, "#405b92")
    text(draw, 38, 466, "Карта МАИ.Еда", 15, bold=True)
    text(draw, 362, 467, "Обновить", 13, bold=True, color=BLUE, anchor="rt")
    text(draw, 38, 494, "Доступно", 13, color="#c5d4f1")
    text(draw, 38, 514, "0 ₽", 32, bold=True)
    text(draw, 362, 532, "Не хватает 97 ₽", 14, bold=True, color=AMBER, anchor="rt")
    button(draw, 38, 566, 326, 43, "Пополнить", fill="#d9e4ff", ink="#122653")
    line(draw, 22, 666, 380)
    button(draw, 22, 681, 358, 52, "Подтвердить · 97 ₽", fill="#233048", ink="#a0aec7")
    return image


def topup():
    image = checkout()
    image = Image.blend(image, Image.new("RGB", image.size, "#080b12"), 0.74)
    draw = ImageDraw.Draw(image)
    box(draw, 0, 174, 402, 610, PANEL, 25, LINE)
    text(draw, 22, 205, "Пополнить демобаланс", 23, bold=True)
    box(draw, 339, 195, 41, 39, CARD, 13)
    text(draw, 359, 214, "×", 22, color=BLUE, anchor="mm")
    text(draw, 22, 250, "Тестовая оплата PayMaster", 14, bold=True, color=BLUE)
    text(draw, 22, 272, "Реальные деньги не списываются.", 14, color=MUTED)
    for index, amount in enumerate(["100 ₽", "300 ₽", "500 ₽", "1 000 ₽"]):
        selected = index == 1
        button(
            draw,
            22 + index * 92,
            310,
            82,
            44,
            amount,
            fill="#233762" if selected else CARD,
            ink=BLUE if selected else INK,
            outline="#889ff9" if selected else LINE,
        )
    text(draw, 22, 376, "Сумма пополнения", 14, bold=True)
    box(draw, 22, 401, 358, 50, CARD, 13, LINE)
    text(draw, 38, 416, "300", 20, bold=True)
    text(draw, 362, 417, "₽", 17, bold=True, color=MUTED, anchor="rt")
    text(draw, 22, 463, "От 100 до 5 000 ₽", 13, color=MUTED)
    button(draw, 22, 496, 358, 50, "Открыть счёт · 300 ₽")
    line(draw, 22, 572, 380)
    text(draw, 22, 593, "История пополнений", 17, bold=True)
    box(draw, 22, 623, 358, 54, CARD, 12)
    text(draw, 36, 638, "Требуется оплата", 14, bold=True)
    text(draw, 36, 656, "4 декабря", 12, color=MUTED)
    text(draw, 365, 639, "500 ₽", 15, bold=True, anchor="rt")
    box(draw, 22, 685, 358, 49, CARD, 12)
    text(draw, 36, 701, "Зачислено", 14, bold=True, color=MINT)
    text(draw, 365, 701, "300 ₽", 15, bold=True, anchor="rt")
    return image


if __name__ == "__main__":
    checkout().save(OUT / "checkout.png", optimize=True)
    topup().save(OUT / "topup.png", optimize=True)
