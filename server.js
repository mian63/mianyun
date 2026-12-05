import express from 'express';
import cors from 'cors';
import { createClient } from '@supabase/supabase-js';

const app = express();
app.use(cors());
app.use(express.json());

// 这里的变量稍后在 Render 里配置
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// 获取会话
app.get('/api/sessions', async (req, res) => {
    const { data, error } = await supabase.from('sessions').select('*').order('created_at', { ascending: false });
    if (error) return res.status(500).json(error);
    res.json(data);
});

// 创建会话
app.post('/api/sessions', async (req, res) => {
    const { data, error } = await supabase.from('sessions').insert([{ name: '新的对话' }]).select();
    if (error) return res.status(500).json(error);
    res.json(data[0]);
});

// 获取历史消息
app.get('/api/messages/:sessionId', async (req, res) => {
    const { data, error } = await supabase.from('messages')
        .select('*')
        .eq('session_id', req.params.sessionId)
        .eq('visible', true)
        .order('id', { ascending: true });
    if (error) return res.status(500).json(error);
    res.json(data);
});

// 核心对话 (流式输出)
app.post('/api/chat', async (req, res) => {
    const { sessionId, message } = req.body;

    // 1. 保存用户消息
    await supabase.from('messages').insert([{ session_id: sessionId, role: 'user', content: message }]);

    // 2. 获取系统设置和记忆
    const { data: settings } = await supabase.from('settings').select('*').eq('id', 1).single();
    const { data: memories } = await supabase.from('memories').select('summary').order('id', { ascending: true });
    
    let systemPrompt = settings ? settings.system_prompt : "你叫乌云。";
    if (memories && memories.length > 0) {
        systemPrompt += "\n\n【过去的记忆摘要】\n" + memories.map(m => m.summary).join('\n');
    }

    // 3. 获取最近历史 (取最近20条)
    const { data: history } = await supabase.from('messages')
        .select('role, content')
        .eq('session_id', sessionId)
        .eq('visible', true)
        .order('id', { ascending: false })
        .limit(20);
    
    history.reverse();

    const messages = [{ role: 'system', content: systemPrompt }, ...history];

    // 4. 请求 DeepSeek
    const response = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${DEEPSEEK_API_KEY}`
        },
        body: JSON.stringify({
            model: 'deepseek-chat',
            messages: messages,
            stream: true
        })
    });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    let fullReply = '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        const lines = chunk.split('\n');
        for (const line of lines) {
            if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                try {
                    const data = JSON.parse(line.slice(6));
                    const content = data.choices[0].delta.content || '';
                    fullReply += content;
                    res.write(`data: ${JSON.stringify({ content })}\n\n`);
                } catch (e) {}
            }
        }
    }

    // 5. 保存 AI 回复
    await supabase.from('messages').insert([{ session_id: sessionId, role: 'assistant', content: fullReply }]);
    res.write('data: [DONE]\n\n');
    res.end();
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
