import json, os, sys
from PIL import Image, ImageDraw, ImageFont

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
FONT = "C:/Windows/Fonts/arial.ttf"
def font(sz): return ImageFont.truetype(FONT, sz)

def render(title, subtitle, items, path, size=(900, 1200), start=0, struck=None, cols=1):
    """items: lista de (qtd, texto). struck: conjunto de índices (globais) riscados."""
    struck = struck or set()
    img = Image.new("RGB", size, "white")
    d = ImageDraw.Draw(img)
    d.text((40, 30), title, fill="black", font=font(34))
    d.text((40, 80), subtitle, fill="black", font=font(24))
    y = 140
    for i, (q, t) in enumerate(items):
        gi = start + i
        line = f"{q}  {t}"
        d.text((50, y), f"{gi+1}.", fill="gray", font=font(22))
        d.text((100, y), line, fill="black", font=font(26))
        if gi in struck:
            w = d.textlength(line, font=font(26))
            d.line((96, y + 16, 104 + w, y + 16), fill="black", width=3)
        y += 44
    img.save(path)
    return path

truth = {}

# Gera as listas FICTÍCIAS da avaliação paga (scripts/eval-b2-paid.mjs). Requer Pillow.
# Lista A — pequena (8 itens, 2 riscados)
A = [("2", "Caderno brochura 96 folhas capa dura azul"), ("12", "Lápis preto nº 2"), ("1", "Caixa de lápis de cor 24 cores"),
     ("1", "Tesoura sem ponta"), ("2", "Cola bastão 40 g"), ("1", "Estojo duplo"), ("1", "Régua 30 cm"), ("3", "Borracha branca macia")]
sA = {1, 4}  # Lápis preto, Cola bastão
render("LISTA DE MATERIAL - 3º ANO", "Aluno: Aluno Ficticio  |  Escola Modelo Ficticia", A, f"{out}/lista_A.png", struck=sA)
truth["A"] = {"total": len(A), "riscados": [A[i][1] for i in sorted(sA)], "ativos": [A[i][1] for i in range(len(A)) if i not in sA]}

# Lista B — média (25 itens, 3 riscados)
B_names = ["Caderno universitário 10 matérias", "Caderno de desenho A3", "Pasta catálogo 50 plásticos", "Caneta azul", "Caneta vermelha",
           "Marca-texto amarelo", "Corretivo líquido", "Fita adesiva transparente", "Papel sulfite A4 pacote 500 folhas", "Grampeador pequeno",
           "Grampos 26/6 caixa", "Clipes nº 2 caixa", "Giz de cera 12 cores", "Tinta guache 6 cores", "Pincel chato nº 12",
           "Massa de modelar 12 cores", "Papel cartão colorido 10 folhas", "EVA liso 5 cores", "Barbante cru rolo", "Lápis grafite 2B",
           "Apontador com depósito", "Transferidor 180 graus", "Compasso escolar", "Calculadora simples", "Dicionário de português"]
B = [(str(1 + (i % 3)), n) for i, n in enumerate(B_names)]
sB = {5, 13, 22}
render("MATERIAL ESCOLAR - 6º ANO", "Aluno: Aluna Ficticia  |  Colegio Exemplo", B, f"{out}/lista_B.png", size=(900, 1400), struck=sB)
truth["B"] = {"total": len(B), "riscados": [B[i][1] for i in sorted(sB)], "ativos": [B[i][1] for i in range(len(B)) if i not in sB]}

# Lista C — extensa (70 itens, 2 páginas em PDF; 6 riscados)
C = [(str(1 + (i % 4)), f"Item de papelaria {i+1:02d} - {['caderno','lápis','caneta','pasta','régua','cola','tesoura','papel','estojo','borracha'][i % 10]} modelo {chr(65 + i % 7)}") for i in range(70)]
sC = {3, 17, 31, 38, 52, 66}
p1 = render("LISTA COMPLETA - ENSINO MÉDIO (pág. 1/2)", "Aluno: Aluno Ficticio Tres  |  Instituto Modelo", C[:35], f"{out}/C_p1.png", size=(1000, 1750), start=0, struck=sC)
p2 = render("LISTA COMPLETA - ENSINO MÉDIO (pág. 2/2)", "Aluno: Aluno Ficticio Tres  |  Instituto Modelo", C[35:], f"{out}/C_p2.png", size=(1000, 1750), start=35, struck=sC)
Image.open(p1).convert("RGB").save(f"{out}/lista_C.pdf", save_all=True, append_images=[Image.open(p2).convert("RGB")])
truth["C"] = {"total": len(C), "riscados": [C[i][1] for i in sorted(sC)], "ativos": [C[i][1] for i in range(len(C)) if i not in sC]}


# Lista D — quantidades/unidades específicas e termos ambíguos (sulfite × sulfitão)
D = [("1 pacote", "Papel sulfite A4 - 500 folhas"), ("2 folhas", "Papel sulfitão branco"), ("3 resmas", "Papel A4 500 folhas"), ("1 caixa", "Grampos 26/6"), ("2 metros", "Papel contact transparente")]
render("MATERIAL - OFICINA", "Aluno: Aluno Ficticio Quatro  |  Escola Modelo", [(q, t) for q, t in D], f"{out}/lista_D.png")
truth["D"] = {"itens": [{"quantidade": q, "produto": t} for q, t in D]}

# Lista E — conjuntos/estojos/mochila (materiais contidos)
E = [("1", "Estojo completo contendo: 2 lápis HB, 1 borracha, 1 apontador, 1 régua 15 cm"), ("1", "Mochila média"), ("1", "Estojo simples")]
render("MATERIAL - 1º ANO", "Aluno: Aluna Ficticia Cinco  |  Colegio Exemplo", E, f"{out}/lista_E.png")
truth["E"] = {"contidos": ["lápis", "borracha", "apontador", "régua"], "categorias": ["estojo", "mochila"]}

# Lista F — 120 itens em 3 páginas (PDF), com produto repetido na virada de página
F = [(str(1 + (i % 3)), "Caderno brochura" if i in (39, 40, 79, 80) else f"Item de papelaria {i+1:03d}") for i in range(120)]
pages = []
for k in range(3):
    chunk = F[k*40:(k+1)*40]
    pages.append(render(f"LISTA GERAL (pág. {k+1}/3)", "Aluno: Aluno Ficticio Seis  |  Instituto Modelo", chunk, f"{out}/F_p{k+1}.png", size=(1000, 2000), start=k*40))
imgs = [Image.open(x).convert("RGB") for x in pages]
imgs[0].save(f"{out}/lista_F.pdf", save_all=True, append_images=imgs[1:])
truth["F"] = {"total": 120, "ativos": [t for _, t in F], "riscados": []}

json.dump(truth, open(f"{out}/truth.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print("ok", list(truth))
