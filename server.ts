import express from 'express';
import { createServer as createViteServer } from 'vite';
import axios from 'axios';
import { parseStringPromise, processors } from 'xml2js';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // AADE API Route
  app.get('/api/aade/afm/:afm', async (req: any, res: any) => {
    const { afm } = req.params;
    const username = process.env.AADE_USERNAME;
    const password = process.env.AADE_PASSWORD;
    const calledByAfm = process.env.AADE_CALLED_BY_AFM;

    if (!username || !password || !calledByAfm) {
      return res.status(500).json({ error: 'Τα διαπιστευτήρια της ΑΑΔΕ δεν έχουν ρυθμιστεί στον server.' });
    }

    const xmlRequest = `
      <env:Envelope xmlns:env="http://www.w3.org/2003/05/soap-envelope" xmlns:ns1="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:ns2="http://rgwspublic2/RgWsPublic2Service" xmlns:ns3="http://rgwspublic2/RgWsPublic2">
        <env:Header>
          <ns1:Security>
            <ns1:UsernameToken>
              <ns1:Username>${username}</ns1:Username>
              <ns1:Password>${password}</ns1:Password>
            </ns1:UsernameToken>
          </ns1:Security>
        </env:Header>
        <env:Body>
          <ns2:rgWsPublic2AfmMethod>
            <ns2:INPUT_REC>
              <ns3:afm_called_by>${calledByAfm}</ns3:afm_called_by>
              <ns3:afm_called_for>${afm}</ns3:afm_called_for>
            </ns2:INPUT_REC>
          </ns2:rgWsPublic2AfmMethod>
        </env:Body>
      </env:Envelope>
    `;

    try {
      const response = await axios.post(
        'https://www1.gsis.gr/wsaade/RgWsPublic2/RgWsPublic2',
        xmlRequest,
        {
          headers: {
            'Content-Type': 'application/soap+xml; charset=utf-8',
          },
        }
      );

      const result = await parseStringPromise(response.data, { 
        explicitArray: false,
        tagNameProcessors: [processors.stripPrefix]
      });
      
      const body = result.Envelope.Body;
      const fault = body.Fault;
      
      if (fault) {
         return res.status(400).json({ error: fault.Reason?.Text || fault.faultstring || 'Άγνωστο σφάλμα ΑΑΔΕ' });
      }
      
      const responseMethod = body.rgWsPublic2AfmMethodResponse;
      if (!responseMethod) {
         return res.status(500).json({ error: 'Μη αναμενόμενη μορφή απάντησης από ΑΑΔΕ.' });
      }

      const rtType = responseMethod.result.rg_ws_public2_result_rtType;
      const errorRec = rtType.error_rec;
      
      if (errorRec && errorRec.error_code) {
         if (typeof errorRec.error_code === 'string' && errorRec.error_code.trim() !== '') {
            return res.status(400).json({ error: errorRec.error_descr });
         }
      }
      
      const basicRec = rtType.basic_rec;
      
      const companyData = {
        name: basicRec.onomasia || '',
        address: `${basicRec.postal_address || ''} ${basicRec.postal_address_no || ''}, ${basicRec.postal_area || ''} ${basicRec.postal_zip_code || ''}`.replace(/\s+/g, ' ').trim(),
        doy: basicRec.doy_descr || '',
        professionTitle: basicRec.commer_title || '',
      };

      res.json(companyData);
    } catch (error: any) {
      console.error('AADE API Error:', error.message);
      res.status(500).json({ error: 'Σφάλμα κατά την επικοινωνία με την ΑΑΔΕ.' });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('/{*path}', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
