# Conectapp — conexión con MySQL

## Qué incluye esta integración
- Backend Node.js + Express.
- Conexión MySQL mediante `mysql2`.
- Registro de clientes y emprendedores.
- Inicio de sesión con contraseñas protegidas con bcrypt y token JWT.
- Registro de sesiones, historial, cierre de sesión actual y revocación de otros dispositivos desde «Mi cuenta».
- Registro de clientes y emprendedores con correo electrónico y una contraseña exclusiva de Conectapp.
- Pantallas de bienvenida y acceso antes del marketplace; las sesiones siguen verificándose en el servidor.
- Catálogo MySQL paginado con productos, servicios, búsqueda y filtros.
- Compras de productos con validación y actualización de inventario.
- Favoritos, reseñas, reservas de servicios y solicitudes de planes guardados en MySQL.
- El catálogo muestra estrellas y comentarios por artículo; incluye 20 productos destacados por categoría con reseñas de ejemplo señaladas.
- Publicación de productos y servicios desde la cuenta de emprendedor.
- Contacto público por servicio: el proveedor autoriza y puede editar o retirar su nombre, correo, teléfono y otras formas de contacto desde «Mi cuenta».
- La interfaz conserva su diseño y ahora usa el nombre Conectapp.

## 1. Crear la base de datos
1. Abre XAMPP y enciende MySQL.
2. Abre phpMyAdmin (`http://localhost/phpmyadmin`).
3. Entra en la pestaña **Importar**.
4. Selecciona `database/conectapp.sql` y ejecútalo.

phpMyAdmin es el panel para administrar MySQL; la aplicación Node se conecta directamente al servidor MySQL en `DB_HOST` y `DB_PORT`.

## 2. Configurar el proyecto
Abre la carpeta del proyecto en VS Code y una terminal en esa carpeta. Ejecuta:

```bash
npm install
```

Copia `.env.example` y crea un archivo llamado `.env` en la raíz. En XAMPP normalmente puedes dejar:

```env
DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=
DB_NAME=conectapp
JWT_SECRET=pon_aqui_una_clave_larga_y_aleatoria
PORT=3000
```

Si tu usuario MySQL tiene contraseña, escríbela en `DB_PASSWORD`.

## 3. Iniciar Conectapp
Con Apache no es necesario para servir esta aplicación; sí debes tener MySQL encendido en XAMPP. En la terminal ejecuta:

```bash
npm run db:migrate
npm run seed:catalog
npm run dev
```

Abre `http://localhost:3000`.

La entrada permite iniciar sesión o registrarse y conduce al marketplace original. El texto de términos es un **borrador**, no un documento legal aprobado: debe revisarse, completarse y aprobarse, junto con la política de privacidad, antes de publicar la plataforma. El registro guarda la versión aceptada y su fecha en la tabla de usuarios. No hay recuperación de contraseña por correo configurada.

Al publicar un servicio, indica un nombre y un correo de contacto autorizados para publicación; el teléfono y otras formas de contacto son opcionales. Los servicios existentes pueden actualizarse desde «Mi cuenta» → «Mis publicaciones» → «Editar contacto». Los datos de la cuenta no se publican automáticamente. Los contactos del catálogo de demostración son ficticios, están señalados como tales y no funcionan.

## 4. Comprobar conexión
Abre `http://localhost:3000/api/health`. Si todo está bien, verás una respuesta con `"database":"connected"`.

## 5. Configurar los planes de pago
Los planes Emprende y En grande usan Stripe Checkout para suscripciones mensuales de 12 y 28 USD, respectivamente. Sin una cuenta de Stripe y la configuración siguiente, no se puede cobrar.

1. Crea y configura una cuenta de Stripe. Empieza con el modo de prueba y usa sus credenciales de prueba; para cobrar de verdad, completa la activación de la cuenta y utiliza las credenciales de producción.
2. Ejecuta `npm run db:migrate` y configura en el archivo `.env` del servidor `APP_BASE_URL` (la URL pública HTTPS de la aplicación), `STRIPE_SECRET_KEY` y `STRIPE_WEBHOOK_SECRET`. Nunca pongas claves en el código ni las compartas.
3. En Stripe, configura un webhook apuntando a `https://TU-DOMINIO/api/webhooks/stripe` y selecciona `checkout.session.completed`, `checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated` y `customer.subscription.deleted`. Copia el secreto de firma del webhook a `STRIPE_WEBHOOK_SECRET`. Para pruebas locales, usa Stripe CLI para reenviar esos eventos a `http://localhost:3000/api/webhooks/stripe` y utiliza el secreto que proporciona la CLI.
4. Activa y configura el portal de clientes de Stripe para que los usuarios puedan administrar sus suscripciones. Reinicia el servidor después de cambiar `.env`.
5. Prueba ambos planes con tarjetas de prueba de Stripe, incluyendo la cancelación y la confirmación por webhook. No se debe considerar activa la suscripción solo por regresar a la página.

Si hay un checkout pendiente, vuelve a elegir el mismo plan para retomarlo. Una suscripción existente se administra desde «Mi cuenta» para evitar contratarla dos veces.

Antes de habilitar cobros reales, completa y verifica los beneficios anunciados: actualmente no se aplica el límite de 30 productos ni se habilitan automáticamente estadísticas, destacados o soporte según el plan. El registro de emprendedores y la publicación de artículos tampoco requieren una suscripción activa.

## Importante
- No compartas tu archivo `.env` ni publiques tu `JWT_SECRET`.
- `npm run db:migrate` añade los campos de aceptación a usuarios y crea las tablas de sesiones y planes sin eliminar datos existentes.
- `npm run seed:catalog` garantiza 2000 productos distribuidos en partes iguales entre Hogar, Moda, Papelería y Digital, 2000 servicios y 20 productos destacados por categoría con imagen propia, estrellas y comentario de ejemplo claramente identificado. Se puede ejecutar de nuevo sin duplicar datos.
- Los registros sin imagen subida reciben una imagen estable cuya URL se genera con el identificador de cada producto o servicio, para evitar compartir la misma imagen de respaldo en el catálogo.
- Los pedidos de productos se guardan en MySQL, pero son demostraciones y no procesan pagos reales. Los planes usan Stripe únicamente después de configurarlo.
