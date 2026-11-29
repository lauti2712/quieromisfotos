# WhatsApp para Quiero Mis Fotos — qué hay que hacer en Meta

El código ya está listo y apagado: se prende solo cuando el Worker tiene las credenciales.

## 1. Cuenta comercial y número (lo hace Lauti)
1. Entrar a https://business.facebook.com con tu Facebook y crear la cuenta comercial "Quiero Mis Fotos" (o usar la de Soluciones Cotidianas).
2. Ir a https://developers.facebook.com → Mis apps → Crear app → tipo **Empresa** → agregar el producto **WhatsApp**.
3. En WhatsApp → Configuración de la API: **agregar número de teléfono** (el chip). Nombre visible: `Quiero Mis Fotos`. Verificar con el SMS.
   - Si el chip ya tiene WhatsApp Business (la app), elegir la opción de conectar el número de la app ("coexistencia").
   - Si tiene WhatsApp común, primero hay que pasarlo a WhatsApp Business o borrar esa cuenta.
4. **Método de pago**: en el Administrador de WhatsApp → Configuración de pagos → cargar la tarjeta.
5. **Verificación del negocio** (Configuración del negocio → Centro de seguridad → Verificación): constancia de CUIT de ARCA, dirección y el sitio quieromisfotos.com.ar. Mientras tanto se puede usar con el límite de 250 personas por día.

## 2. Token y datos para el Worker
1. Configuración del negocio → Usuarios del sistema → crear uno (Administrador) → asignarle la app y la cuenta de WhatsApp → **Generar token** sin vencimiento, con los permisos `whatsapp_business_messaging` y `whatsapp_business_management`.
2. Anotar el **ID del número de teléfono** (WhatsApp → Configuración de la API).
3. Anotar la **clave secreta de la app** (Configuración de la app → Básica).
4. Pasarme las tres cosas; las cargo como secretos del Worker (no van al código):
   ```
   npx wrangler secret put WA_TOKEN
   npx wrangler secret put WA_PHONE_ID
   npx wrangler secret put WA_APP_SECRET
   npx wrangler secret put WA_VERIFY_TOKEN   # una palabra cualquiera que inventamos
   ```

## 3. Webhook (para que el bot reciba los mensajes)
WhatsApp → Configuración → Webhook:
- URL: `https://api.quieromisfotos.com.ar/wa/webhook`
- Token de verificación: el mismo WA_VERIFY_TOKEN
- Suscribirse al campo **messages**.

## 4. Plantillas (Administrador de WhatsApp → Plantillas de mensajes → Crear)
Idioma: **Español (ARG)**. El botón es de tipo "Visitar sitio web", URL dinámica.

**qmf_fotos_listas** — categoría *Utilidad*
> ¡Hola! Tus fotos de {{1}} ya están listas 📸 Descargalas en alta calidad y sin marca de agua desde el botón.

Botón: `Ver mis fotos` → `https://ver.quieromisfotos.com.ar/p/{{1}}`
(ejemplo para Meta: `{{1}}` = "Talleres vs Empalme"; botón = `abc123.xyz`)

**qmf_compra_pendiente** — categoría *Marketing* (Meta la suele clasificar así)
> Hola 👋 Tus {{1}} fotos de {{2}} quedaron sin pagar. Todavía estás a tiempo: el álbum sigue disponible. Podés pagar con tarjeta, sin cuenta de Mercado Pago.

Botón: `Terminar mi compra` → `https://ver.quieromisfotos.com.ar/p/{{1}}`
(ejemplo: `{{1}}` = "3", `{{2}}` = "Talleres vs Empalme")

## 5. Prender
En el panel → Plataforma → "📲 Compras sin terminar y WhatsApp": cargar el número del bot y guardar.
Desde ahí:
- Después de pagar aparece "Recibir mis fotos por WhatsApp" (el comprador escribe y el bot le manda las fotos como archivo).
- Al comprador que eligió WhatsApp en el carrito le llega "fotos listas" al pagar y, si no termina, un recordatorio.
