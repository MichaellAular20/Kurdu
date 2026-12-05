import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import axios from 'axios';
import FormData from 'form-data';
import bcrypt from 'bcryptjs';
import { cpf, cnpj } from 'cpf-cnpj-validator';
import { Resend } from 'resend';
import { MercadoPagoConfig, Preference, Payment } from 'mercadopago';
import { createClient } from '@supabase/supabase-js';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

// ⚠️ PON AQUÍ TU UUID DE ADMINISTRADOR REAL ⚠️
const ADMIN_USER_ID = 'dadc636c-9135-49da-82e2-bd646280b752'; 

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));

// Configuración de clientes
const resend = new Resend(process.env.RESEND_API_KEY);
const mpClient = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

async function moderateImage(buffer, mimetype) {
  try {
    const form = new FormData();
    form.append('media', buffer, { filename: 'upload.jpg', contentType: mimetype });
    form.append('models', 'nudity-2.1,offensive-2.0');
    form.append('api_user', process.env.MODERATION_API_USER);
    form.append('api_secret', process.env.MODERATION_API_SECRET);
    const response = await axios.post('https://api.sightengine.com/1.0/check.json', form, { headers: form.getHeaders(), timeout: 15000 });
    const data = response.data;
    if (data.status !== 'success') throw new Error('Sightengine error');
    const nudity = data.nudity || {}; const offensive = data.offensive || {};
    const blocked = (nudity.sexual_activity > 0.5) || (nudity.sexual_display > 0.5) || (nudity.erotica > 0.5) || (offensive.prob > 0.7);
    return { blocked };
  } catch (err) { return { blocked: true, error: 'No se pudo verificar la imagen.' }; }
}

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// ================= RUTAS DE AUTENTICACIÓN =================
app.post('/api/register', async (req, res) => {
  try {
    const { name, email, docType, doc, password } = req.body;
    if (!name || !email || !doc || !password) return res.status(400).json({ error: 'Campos obligatorios' });
    if (password.length < 6) return res.status(400).json({ error: 'Contraseña muy corta' });
    const isValid = docType === 'cpf' ? cpf.isValid(doc) : cnpj.isValid(doc);
    if (!isValid) return res.status(400).json({ error: `${docType.toUpperCase()} inválido` });
    const { data: existingUser } = await supabase.from('users').select('id').eq('email', email.toLowerCase()).single();
    if (existingUser) return res.status(409).json({ error: 'E-mail já cadastrado' });
    const passwordHash = await bcrypt.hash(password, 12);
    const { data, error } = await supabase.from('users').insert([{ name: name.trim(), email: email.toLowerCase().trim(), doc_type: docType, doc: doc.replace(/\D/g, ''), password_hash: passwordHash }]).select().single();
    if (error) throw error;
    try { await resend.emails.send({ from: process.env.RESEND_FROM || 'Kurdu <onboarding@resend.dev>', to: email, subject: 'Bem-vindo ao Kurdu', html: `<h1>Olá ${name}</h1><p>Sua conta foi criada.</p>` }); } catch (e) { }
    res.json({ ok: true, user: { id: data.id, name: data.name, email: data.email, docType: data.doc_type, hasPaid: data.has_paid } });
  } catch (err) { res.status(500).json({ error: 'Error interno' }); }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const { data: user, error } = await supabase.from('users').select('*').eq('email', email.toLowerCase().trim()).single();
    if (error || !user) return res.status(401).json({ error: 'Credenciales inválidas' });
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Credenciales inválidas' });
    const token = Buffer.from(`${user.id}:${Date.now()}`).toString('base64');
    res.json({ ok: true, token, user: { id: user.id, name: user.name, email: user.email, docType: user.doc_type, hasPaid: user.has_paid, avatar_url: user.avatar_url } });
  } catch (err) { res.status(500).json({ error: 'Error interno' }); }
});

// Obtener datos del perfil
app.get('/api/user/profile', auth, async (req, res) => {
  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('name, email, doc_type, doc, avatar_url')
      .eq('id', req.user.id)
      .single();
      
    if (error) throw error;
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: 'Erro ao carregar perfil' });
  }
});

// Actualizar perfil (Nombre y Foto)
app.put('/api/user/profile', auth, upload.single('avatar'), async (req, res) => {
  try {
    const { name } = req.body;
    let avatarUrl = undefined;

    if (!name) return res.status(400).json({ error: 'Nome é obrigatório' });

    // Si el usuario subió una nueva foto, la moderamos y guardamos
    if (req.file) {
      const moderation = await moderateImage(req.file.buffer, req.file.mimetype);
      if (moderation.blocked) {
        return res.status(400).json({ error: '⚠️ Foto bloqueada: conteúdo inapropriado.' });
      }
      const base64 = req.file.buffer.toString('base64');
      avatarUrl = `data:${req.file.mimetype};base64,${base64}`;
    }

    // Preparamos los datos a actualizar
    const updateData = { name };
    if (avatarUrl) updateData.avatar_url = avatarUrl;

    const { error } = await supabase
      .from('users')
      .update(updateData)
      .eq('id', req.user.id);

    if (error) throw error;

    res.json({ ok: true, name, avatar_url: avatarUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro ao atualizar perfil' });
  }
});

async function auth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No autenticado' });
  try {
    const decoded = Buffer.from(token, 'base64').toString();
    const userId = decoded.split(':')[0];
    const { data: user } = await supabase.from('users').select('*').eq('id', userId).single();
    if (!user) return res.status(401).json({ error: 'Sesión inválida' });
    req.user = user; next();
  } catch { return res.status(401).json({ error: 'Token inválido' }); }
}

// ================= RUTAS DE MÉTRICAS (ADMIN) =================
app.get('/api/admin/check', auth, (req, res) => {
  res.json({ isAdmin: req.user.id === ADMIN_USER_ID });
});

app.post('/api/metrics/visit', async (req, res) => {
  try {
    const { error } = await supabase.rpc('increment_visits');
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Error al registrar visita' }); }
});

app.get('/api/admin/metrics', auth, async (req, res) => {
  try {
    if (req.user.id !== ADMIN_USER_ID) return res.status(403).json({ error: 'Acesso negado' });
    const { count: userCount, error: userError } = await supabase.from('users').select('*', { count: 'exact', head: true });
    if (userError) throw userError;
    const { data: visitData, error: visitError } = await supabase.from('page_metrics').select('visit_count').eq('id', 1).single();
    if (visitError) throw visitError;
    res.json({ visits: visitData.visit_count, users: userCount });
  } catch (err) { res.status(500).json({ error: 'Error al cargar métricas' }); }
});

// ================= RUTAS DE ANUNCIOS =================
app.get('/api/ads', async (req, res) => {
  const { data, error } = await supabase.from('ads').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  const mapped = data.map(a => ({ id: a.id, cat: a.cat, title: a.title, desc: a.description, price: a.price, imageUrl: a.image_url, authorEmail: a.author_email, authorName: a.author_name, date: a.created_at }));
  res.json(mapped);
});

app.get('/api/ads/:id', auth, async (req, res) => {
  const { data, error } = await supabase.from('ads').select('*').eq('id', req.params.id).single();
  if (error || !data) return res.status(404).json({ error: 'No encontrado' });
  res.json({ id: data.id, cat: data.cat, title: data.title, desc: data.description, price: data.price, imageUrl: data.image_url, authorEmail: data.author_email, authorName: data.author_name, date: data.created_at });
});

app.delete('/api/ads/:id', auth, async (req, res) => {
  const { data: ad } = await supabase.from('ads').select('author_email').eq('id', req.params.id).single();
  if (!ad || ad.author_email !== req.user.email) return res.status(403).json({ error: 'No autorizado' });
  await supabase.from('ads').delete().eq('id', req.params.id);
  res.json({ ok: true });
});

// ================= RUTAS DE PAGO =================
app.post('/api/payment/create', auth, async (req, res) => {
  try {
    const { title, desc, price, cat, imageBase64 } = req.body;
    if (imageBase64) {
      const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');
      const buffer = Buffer.from(base64Data, 'base64');
      const mimetype = imageBase64.match(/^data:(image\/\w+);base64,/)?.[1] || 'image/jpeg';
      const moderation = await moderateImage(buffer, mimetype);
      if (moderation.blocked) return res.status(400).json({ error: '⚠️ Imagen bloqueada: contenido inapropiado.' });
    }
    const pendingId = uid();
    await supabase.from('pending_ads').insert([{ id: pendingId, ad_data: { title, desc, price, cat, imageUrl: imageBase64 || null }, user_email: req.user.email }]);
    const payment = new Payment(mpClient);
    const result = await payment.create({ body: { transaction_amount: 5.10, description: 'Publicación - Kurdu', payment_method_id: 'pix', payer: { email: req.user.email, first_name: req.user.name.split(' ')[0], last_name: req.user.name.split(' ')[1] || 'Silva' }, external_reference: pendingId, notification_url: `${process.env.APP_URL}/api/webhook/mercadopago` } });
    res.json({ ok: true, paymentId: result.id, qrCode: result.point_of_interaction.transaction_data.qr_code, qrCodeBase64: result.point_of_interaction.transaction_data.qr_code_base64 });
  } catch (err) { res.status(500).json({ error: 'Error Pix: ' + (err.message || 'Desconocido') }); }
});

app.post('/api/webhook/mercadopago', async (req, res) => {
  try {
    const { type, data } = req.body;
    if (type === 'payment' && data?.id) {
      const payment = new Payment(mpClient); const paymentData = await payment.get({ id: data.id });
      if (paymentData.status === 'approved' && paymentData.external_reference) {
        const pendingId = paymentData.external_reference;
        const { data: pending } = await supabase.from('pending_ads').select('*').eq('id', pendingId).single();
        if (pending) {
          const { data: user } = await supabase.from('users').select('*').eq('email', pending.user_email).single();
          if (user) {
            await supabase.from('ads').insert([{ cat: pending.ad_data.cat || 'varios', title: pending.ad_data.title, description: pending.ad_data.desc, price: pending.ad_data.price || '', image_url: pending.ad_data.imageUrl, author_email: user.email, author_name: user.name }]);
            await supabase.from('users').update({ has_paid: true }).eq('id', user.id);
            await supabase.from('pending_ads').delete().eq('id', pendingId);
          }
        }
      }
    }
    res.status(200).end();
  } catch (err) { res.status(200).end(); }
});

app.post('/api/payment/verify-manual', auth, async (req, res) => {
  try {
    const { paymentId } = req.body;
    const payment = new Payment(mpClient); const paymentData = await payment.get({ id: paymentId });
    if (paymentData.status === 'approved') {
      const pendingId = paymentData.external_reference;
      const { data: alreadyExists } = await supabase.from('ads').select('id').eq('id', pendingId).single();
      if (alreadyExists) return res.json({ ok: true, message: 'Anuncio ya publicado' });
      const { data: pending } = await supabase.from('pending_ads').select('*').eq('id', pendingId).single();
      if (pending) {
        const { data: user } = await supabase.from('users').select('*').eq('email', pending.user_email).single();
        if (user) {
          await supabase.from('ads').insert([{ cat: pending.ad_data.cat || 'varios', title: pending.ad_data.title, description: pending.ad_data.desc, price: pending.ad_data.price || '', image_url: pending.ad_data.imageUrl, author_email: user.email, author_name: user.name }]);
          await supabase.from('pending_ads').delete().eq('id', pendingId);
          return res.json({ ok: true, message: 'Anuncio publicado con éxito' });
        }
      }
    }
    res.status(400).json({ error: 'El pago aún no está aprobado o no se encontró el pendiente.' });
  } catch (error) { res.status(500).json({ error: 'Error al verificar pago' }); }
});

// ================= RUTAS DE CHAT =================
app.get('/api/ads/:id/messages', auth, async (req, res) => {
  const { data } = await supabase.from('messages').select('*').eq('ad_id', req.params.id).eq('is_hidden', false).order('created_at', { ascending: true });
  const mapped = (data || []).map(m => ({ id: m.id, from: m.sender_email, text: m.text, date: m.created_at }));
  res.json(mapped);
});

app.post('/api/ads/:id/messages', auth, async (req, res) => {
  const { text } = req.body;
  if (!text?.trim()) return res.status(400).json({ error: 'Vacío' });
  await supabase.from('messages').insert([{ ad_id: req.params.id, sender_email: req.user.email, text: text.trim() }]);
  res.json({ ok: true });
});

// ================= RUTAS DE CHAT =================

// Ocultar un mensaje (SOLO el dueño del anuncio)
app.put('/api/messages/:id/hide', auth, async (req, res) => {
  try {
    const messageId = req.params.id;
    const userEmail = req.user.email;

    // 1. Buscar el mensaje y el anuncio asociado (JOIN)
    const { data: message, error: msgError } = await supabase
      .from('messages')
      .select('id, sender_email, ad_id, ads(author_email)')
      .eq('id', messageId)
      .single();

    if (msgError || !message) {
      return res.status(404).json({ error: 'Mensagem não encontrada' });
    }

    // 2. VALIDACIÓN CRÍTICA: ¿Es el dueño del anuncio?
    const isAdOwner = message.ads.author_email === userEmail;
    
    if (!isAdOwner) {
      return res.status(403).json({ 
        error: 'Apenas o anunciante pode ocultar mensagens neste anúncio.' 
      });
    }

    // 3. Soft-delete: marcar como oculto
    const { error: updateError } = await supabase
      .from('messages')
      .update({ is_hidden: true })
      .eq('id', messageId);

    if (updateError) throw updateError;

    res.json({ 
      ok: true, 
      message: 'Mensagem ocultada com sucesso',
      messageId: messageId 
    });

  } catch (err) {
    console.error('Error hiding message:', err);
    res.status(500).json({ error: 'Erro interno ao ocultar mensagem' });
  }
});

// Obtener mensajes (ya filtra los ocultos automáticamente)
app.get('/api/ads/:id/messages', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('messages')
      .select('*')
      .eq('ad_id', req.params.id)
      .eq('is_hidden', false)
      .order('created_at', { ascending: true });

    if (error) throw error;

    const mapped = (data || []).map(m => ({
      id: m.id,
      from: m.sender_email,
      text: m.text,
      date: m.created_at
    }));
    res.json(mapped);
  } catch (err) {
    res.status(500).json({ error: 'Erro ao carregar mensagens' });
  }
});

// ================= RUTAS DE SUGERENCIAS =================
app.post('/api/suggestions', async (req, res) => {
  try {
    const { type, text, userEmail } = req.body;
    if (!text) return res.status(400).json({ error: 'Mensaje vacío' });
    await resend.emails.send({ from: process.env.RESEND_FROM || 'Kurdu <onboarding@resend.dev>', to: 'aular.ads@gmail.com', subject: `💡 Nova sugestão (${type}) no Kurdu`, html: `<h2>Nova sugestão</h2><p><strong>De:</strong> ${userEmail}</p><p><strong>Tipo:</strong> ${type}</p><p><strong>Mensagem:</strong> ${text}</p>` });
    res.json({ ok: true });
  } catch (error) { res.status(500).json({ error: 'Error interno' }); }
});

// ================= SERVIDOR =================
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Servidor en http://localhost:${PORT}`));